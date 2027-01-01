import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV = "test";

const { run, reconcile } = await import("../import.js");

const ME = 23804942;
const ENV = {
    SPLITWISE_API_KEY: "test-api-key",
    SPLITWISE_COOKIE_PATH: "/tmp/non_existent_test_cookie_path.txt",
    CATEGORY_PREDICTION_SERVER_URL: "http://predictor.test"
};
const CLEARED = ["SPLITWISE_SESSION_COOKIE", "DRY_RUN", "READ_ONLY"];

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

const expense = (overrides = {}) => ({
    id: 1,
    description: "Made-up lunch",
    date: "2026-03-10T09:00:00Z",
    currency_code: "INR",
    payment: false,
    group_id: 0,
    users: [{ user_id: ME, owed_share: "200.0" }],
    ...overrides
});

/** Runs the importer against fake servers; returns every URL called and the bodies sent to the tracker. */
const importWith = async (expenses, { predict, exists, insert, runs = 1, start = run } = {}) => {
    const urls = [];
    const saved = [];
    const logs = [];
    for (const method of ["log", "warn"]) mock.method(console, method, (...args) => logs.push(args.join(" ")));
    mock.method(globalThis, "fetch", async (input, options = {}) => {
        const url = input.toString();
        urls.push(url);
        if (url.includes("get_groups")) return json({ groups: [{ id: 0, name: "Non-group expenses" }] });
        if (url.includes("get_expenses")) {
            const params = new URL(url).searchParams;
            const offset = Number(params.get("offset") ?? 0);
            return json({ expenses: expenses.slice(offset, offset + Number(params.get("limit"))) });
        }
        if (url.startsWith("http://predictor.test")) return predict ? predict() : json({ categoryId: 13 });
        if (url.includes("checkExpenseExistsBySplitwiseId")) return exists ? exists() : json({ exists: false });
        if (url.includes("/expenseEntry") && options.method === "POST") {
            saved.push(JSON.parse(options.body));
            return insert ? insert() : json({ id: 77 });
        }
        return new Response("OK");
    });
    await Promise.all(Array.from({ length: runs }, () => start()));
    return { urls, saved, logs: logs.join("\n") };
};

describe("Turning Splitwise expenses into tracker entries", () => {
    let before;

    beforeEach(() => {
        before = Object.fromEntries([...Object.keys(ENV), ...CLEARED].map(k => [k, process.env[k]]));
        Object.assign(process.env, ENV);
        for (const k of CLEARED) delete process.env[k];
    });

    afterEach(() => {
        for (const [k, v] of Object.entries(before)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        mock.restoreAll();
    });

    describe("currency", () => {
        for (const currency of ["INR", "THB"]) {
            it(`passes a ${currency} share on as it is, with its currency and no rupee amount`, async () => {
                const { saved } = await importWith([
                    expense({ currency_code: currency, users: [{ user_id: ME, owed_share: "100.33" }] })
                ]);
                assert.equal(saved[0].originalAmount, 100.33);
                assert.equal(saved[0].originalCurrency, currency);
                assert.equal("amount" in saved[0], false);
            });
        }
    });

    describe("category", () => {
        it("saves the predicted category", async () => {
            const { saved } = await importWith([expense()]);
            assert.equal(saved[0].typeId, 13);
        });

        const unusable = {
            "an HTTP error, even with a category in the body": () => json({ categoryId: 13 }, 500),
            "an answer without a category": () => json({}),
            "a network failure": () => { throw new Error("fetch failed"); }
        };
        for (const [name, predict] of Object.entries(unusable)) {
            it(`holds the expense back on ${name}`, async () => {
                const { saved, logs } = await importWith([expense()], { predict });
                assert.equal(saved.length, 0);
                assert.match(logs, /Holding back .*ID: 1\b.*[Cc]ategory/);
            });
        }

        it("holds the expense back when the predictor URL is not set", async () => {
            delete process.env.CATEGORY_PREDICTION_SERVER_URL;
            const { saved, logs } = await importWith([expense()]);
            assert.equal(saved.length, 0);
            assert.match(logs, /CATEGORY_PREDICTION_SERVER_URL is not set/);
        });
    });

    it("passes the date and time on as they are, also for a backdated expense", async () => {
        const { saved } = await importWith([expense({ date: "2026-03-10T20:15:30Z", created_at: "2026-03-14T20:15:31Z" })]);
        assert.equal(saved[0].date, "2026-03-10T20:15:30Z");
    });

    describe("what is not an expense of the user's", () => {
        for (const [name, overrides] of Object.entries({
            "a payment": { payment: true },
            "an expense deleted in Splitwise": { deleted_at: "2026-03-11T09:00:00Z" },
            "a zero share": { users: [{ user_id: ME, owed_share: "0.0" }] },
            "an expense the user has no part in": { users: [{ user_id: 1, owed_share: "50.0" }] },
            "a 'Settle all balances' entry": { description: "Settle all balances" }
        })) {
            it(`skips ${name}`, async () => {
                const { saved } = await importWith([expense(overrides)]);
                assert.equal(saved.length, 0);
            });
        }
    });

    it("saves an expense once when a run is triggered during another", async () => {
        const { saved } = await importWith([expense()], { runs: 2 });
        assert.equal(saved.length, 1);
    });

    describe("daily reconciliation", () => {
        const many = (count) => Array.from({ length: count }, (_, i) => expense({ id: i + 1 }));
        const fetched = (urls) => urls.filter(u => u.includes("get_expenses")).map(u => {
            const params = new URL(u).searchParams;
            return [Number(params.get("offset") ?? 0), Number(params.get("limit"))];
        });

        it("saves an old expense that the regular run no longer reaches", async () => {
            const old = [...many(700).map(e => ({ ...e, payment: true })), expense({ id: 9001 })];
            assert.deepEqual((await importWith(old)).saved, []);
            mock.restoreAll();
            const { saved } = await importWith(old, { start: reconcile });
            assert.deepEqual(saved.map(e => e.splitwiseExpenseId), [9001]);
        });

        it("reads the latest 1000 in batches of 500 and no further", async () => {
            const { urls } = await importWith(many(1200).map(e => ({ ...e, payment: true })), { start: reconcile });
            assert.deepEqual(fetched(urls), [[0, 500], [500, 500]]);
        });

        it("stops when Splitwise has no more", async () => {
            const { urls } = await importWith([expense()], { start: reconcile });
            assert.equal(fetched(urls).length, 1);
        });

        it("does not save again what the tracker has", async () => {
            const { saved } = await importWith([expense()], { start: reconcile, exists: () => json({ exists: true }) });
            assert.equal(saved.length, 0);
        });

        it("saves an expense once when it overlaps a regular run", async () => {
            const { saved } = await importWith([expense()], { start: () => Promise.all([run(), reconcile()]) });
            assert.equal(saved.length, 1);
        });
    });

    describe("tracker", () => {
        it("asks for no category when the expense is already saved", async () => {
            const { saved, urls } = await importWith([expense({ currency_code: "THB" })], { exists: () => json({ exists: true }) });
            assert.equal(saved.length, 0);
            assert.equal(urls.some(u => u.includes("predictor.test")), false);
        });

        it("does not insert when it can't tell whether the expense is already saved", async () => {
            const { saved } = await importWith([expense()], { exists: () => new Response("(conn=-1) down", { status: 500 }) });
            assert.equal(saved.length, 0);
        });

        it("logs the new entry's id", async () => {
            const { logs } = await importWith([expense()]);
            assert.match(logs, /Expense inserted: 77/);
            assert.doesNotMatch(logs, /error/i);
        });

        it("logs the tracker's reason when it refuses an entry", async () => {
            const { logs } = await importWith([expense()], { insert: () => new Response("Input Invalid", { status: 400 }) });
            assert.match(logs, /Insert expense error: .*400.*Input Invalid/);
        });

        it("carries on with the next expense when the tracker has no rate", async () => {
            const { saved, logs } = await importWith([expense({ id: 1 }), expense({ id: 2 })], { insert: () => new Response("No rate", { status: 503 }) });
            assert.equal(saved.length, 2);
            assert.match(logs, /Insert expense error: .*503.*No rate/);
        });
    });
});
