// Reads one public feed (https://likeremote.com/feeds/internships-<region>.json) and keeps
// ONLY the whitelisted fields. The feed is already free of employer links, but this is the
// second lock: whatever else it carries is dropped here, never copied into the repo.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { categoryKey } from "./categories.mjs";
import { plain } from "./text.mjs";

export const FEED_BASE = "https://likeremote.com/feeds/";
const JOB_URL = /^https:\/\/likeremote\.com\/jobs\/([^\s/?#"'`<>()[\]\\|*]{1,200})\/?(?:[?#].*)?$/;
const MODES = { onsite: "On-site", hybrid: "Hybrid", remote: "Remote" };
const ISO_DAY = /^\d{4}-\d{2}-\d{2}/;

/** One feed row to the stored shape, or null when it is not a usable likeremote.com job. */
export function cleanJob(raw) {
	if (!raw || typeof raw !== "object") return null;
	const m = JOB_URL.exec(String(raw.url ?? ""));
	const company = plain(raw.company, 80);
	const title = plain(raw.title, 140);
	const posted = String(raw.posted_at ?? "").slice(0, 10);
	if (!m || !company || !title || !ISO_DAY.test(posted)) return null;
	const cc = /^[A-Z]{2}$/.test(raw.country_code ?? "") ? raw.country_code : null;
	const job = {
		slug: m[1],
		company,
		title,
		city: plain(raw.city, 60) || null,
		country_code: cc,
		work_mode: MODES[raw.work_arrangement] ?? null,
		salary: plain(raw.salary, 40) || null,
		posted,
		category: categoryKey(raw.category),
	};
	if (raw.status === "closed" && ISO_DAY.test(String(raw.closed_at ?? ""))) job.closed_at = String(raw.closed_at).slice(0, 10);
	return job;
}

/** Whole-feed validation. Refuses (throws) rather than return a partial list. */
export function parseFeed(body, region) {
	if (!body || typeof body !== "object" || !Array.isArray(body.jobs)) throw new Error(`feed ${region}: no jobs array`);
	if (body.region !== undefined && body.region !== region) throw new Error(`feed ${region}: says region ${body.region}`);
	if (!ISO_DAY.test(String(body.generated_at ?? ""))) throw new Error(`feed ${region}: no generated_at`);
	const jobs = [];
	const seen = new Set();
	for (const raw of body.jobs) {
		const job = cleanJob(raw);
		if (job && !seen.has(job.slug)) {
			seen.add(job.slug);
			jobs.push(job);
		}
	}
	if (body.jobs.length > 0 && jobs.length < body.jobs.length / 2) {
		throw new Error(`feed ${region}: only ${jobs.length} of ${body.jobs.length} rows are usable; refusing it`);
	}
	const count = Number.isInteger(body.count) && body.count >= jobs.length ? body.count : jobs.length;
	return { region, generated_at: String(body.generated_at), count, jobs };
}

/**
 * Waits between tries, in ms: about 2½ minutes in all. The site answers 503 when its database is busy for
 * a minute (2026-12-04 and 2026-12-11: the 3-second read limit hit, health checks too); three tries over
 * 6 seconds gave up inside that minute and turned the run red.
 */
export const RETRY_WAITS_MS = [5_000, 15_000, 30_000, 45_000, 60_000];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Download (or, with `dir`, read from disk) one region's feed. A 5xx, a 429, a timeout or a network error is
 * tried again; any other answer (404, a broken file) fails at once. The last failure still throws: a red run
 * is how the owner hears of it.
 */
export async function loadFeed(region, { base = FEED_BASE, dir, fetchImpl = fetch, waits = RETRY_WAITS_MS, wait = sleep, log = console.log }) {
	if (dir) return parseFeed(JSON.parse(await readFile(join(dir, `internships-${region}.json`), "utf8")), region);
	const url = `${base}internships-${region}.json`;
	for (let attempt = 0; ; attempt++) {
		let res;
		try {
			res = await fetchImpl(url, { headers: { accept: "application/json", "user-agent": "likeremote-github-lists" }, signal: AbortSignal.timeout(30_000) });
		} catch (err) {
			if (attempt >= waits.length) throw err;
			log(`${url}: ${err?.message ?? err}; trying again in ${waits[attempt] / 1000}s`);
			await wait(waits[attempt]);
			continue;
		}
		if (res.ok) return parseFeed(JSON.parse(await res.text()), region);
		const passing = res.status >= 500 || res.status === 429;
		if (!passing || attempt >= waits.length) throw new Error(`${url}: HTTP ${res.status}`);
		log(`${url}: HTTP ${res.status}; trying again in ${waits[attempt] / 1000}s`);
		await wait(waits[attempt]);
	}
}
