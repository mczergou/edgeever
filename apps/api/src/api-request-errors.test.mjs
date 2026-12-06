import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCloudflareStorageAdapter } from "./cloudflare-storage-adapter.ts";
import { clampNumber } from "./entity-utils.ts";
import { fetchEdgeEverApp } from "./index.ts";
import { createSelfHostedStorageAdapter } from "./self-hosted-storage-adapter.ts";

const temporaryDirectories = [];
const databases = [];
afterEach(async () => {
  for (const database of databases.splice(0)) database.close();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const createEnvironment = async ({ inMemory = false } = {}) => {
  const directory = await mkdtemp(`${tmpdir()}/edgeever-request-errors-`);
  temporaryDirectories.push(directory);
  const database = new Database(inMemory ? ":memory:" : join(directory, "edgeever.sqlite"), { create: true });
  databases.push(database);
  database.exec("PRAGMA foreign_keys = ON");
  const migrationDirectory = new URL("../../../migrations/", import.meta.url);
  for (const name of (await readdir(migrationDirectory)).filter((value) => value.endsWith(".sql")).sort()) {
    database.exec(await readFile(new URL(name, migrationDirectory), "utf8"));
  }
  database.query("INSERT OR IGNORE INTO workspaces (id, name, is_personal) VALUES ('ws_default', 'Personal', 1)").run();
  return {
    storage: createSelfHostedStorageAdapter(database, join(directory, "resources")),
    EDGE_EVER_ALLOW_UNAUTHENTICATED: "true",
    EDGE_EVER_RUNTIME: "self-hosted-bun",
  };
};

const request = (environment, path, init = {}) => fetchEdgeEverApp(
  new Request(`http://edgeever.test${path}`, init),
  environment,
  { waitUntil: () => undefined, passThroughOnException: () => undefined },
);

const jsonPost = (body) => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body,
});


describe("D1-only Cloudflare deployments", () => {
  test("requires authentication, saves external image links, and rejects binary attachments", async () => {
    const fixture = await createEnvironment({ inMemory: true });
    const bindings = { DB: fixture.storage.db };
    const environment = {
      ...fixture,
      storage: createCloudflareStorageAdapter(bindings),
      EDGE_EVER_ALLOW_UNAUTHENTICATED: undefined,
      EDGE_EVER_AUTH_USERNAME: "admin",
      EDGE_EVER_AUTH_PASSWORD: "test-only-d1-deployment-password",
      EDGE_EVER_RUNTIME: "cloudflare-workers",
    };

    const accidentalMissingBinding = await request(environment, "/api/health");
    expect(accidentalMissingBinding.status).toBe(503);
    expect((await accidentalMissingBinding.json()).error.code).toBe("object_storage_not_ready");

    environment.storage = createCloudflareStorageAdapter({
      ...bindings,
      EDGE_EVER_DISABLE_BUILTIN_STORAGE: "true",
    });
    const health = await request(environment, "/api/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({
      ok: true,
      storage: { database: "d1", resources: "disabled" },
    });
    expect((await request(environment, "/api/v1/memos")).status).toBe(401);

    const login = await request(environment, "/api/v1/auth/login", jsonPost(JSON.stringify({
      username: "admin",
      password: environment.EDGE_EVER_AUTH_PASSWORD,
    })));
    expect(login.status).toBe(200);
    const cookie = login.headers.get("Set-Cookie")?.split(";")[0];
    expect(cookie).toBeTruthy();
    const write = (path, body) => request(environment, path, {
      ...jsonPost(JSON.stringify(body)),
      headers: { "Content-Type": "application/json", Cookie: cookie },
    });

    const notebook = await write("/api/v1/notebooks", { name: "External-image notes" });
    expect(notebook.status).toBe(201);
    const imageUrl = "https://images.example.com/note.png";
    const created = await write("/api/v1/memos", {
      notebookId: (await notebook.json()).notebook.id,
      title: "Hosted image",
      contentMarkdown: `![Hosted image](${imageUrl})`,
    });
    expect(created.status).toBe(201);
    const memoPath = `/api/v1/memos/${(await created.json()).memo.id}`;
    const readBack = await request(environment, memoPath, { headers: { Cookie: cookie } });
    expect(readBack.status).toBe(200);
    expect(JSON.stringify(await readBack.json())).toContain(imageUrl);

    const form = new FormData();
    form.set("file", new File(["test"], "attachment.txt", { type: "text/plain" }));
    const upload = await request(environment, `${memoPath}/resources`, {
      method: "POST",
      headers: { Cookie: cookie },
      body: form,
    });
    expect(upload.status).toBe(503);
    expect((await upload.json()).error.code).toBe("object_storage_unavailable");
  });
});

describe("API request errors", () => {
  test("reports a malformed JSON body as a client error", async () => {
    const environment = await createEnvironment();
    const response = await request(environment, "/api/v1/notebooks", jsonPost("{\"name\":"));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: { code: "bad_request", message: "Malformed JSON in request body" },
    });
  });

  test("reports an oversized body as payload too large", async () => {
    const environment = await createEnvironment();
    const oversized = JSON.stringify({ prompt: "x".repeat(450_000) });

    for (const path of ["/api/v1/plugins/ai/generate", "/api/v1/companion/turns"]) {
      const response = await request(environment, path, jsonPost(oversized));
      expect({ path, status: response.status }).toEqual({ path, status: 413 });
      expect(await response.json()).toEqual({
        error: { code: "payload_too_large", message: "The request body is too large." },
      });
    }
  });

  test("accepts a fractional list limit instead of failing in SQL", async () => {
    const environment = await createEnvironment();
    const response = await request(environment, "/api/v1/memos?limit=1.5");

    expect(response.status).toBe(200);
    expect(Array.isArray((await response.json()).memos)).toBe(true);
  });

  test("clamps limits and offsets to whole numbers", () => {
    expect(clampNumber(1.5, 1, 100)).toBe(1);
    expect(clampNumber(99.9, 1, 100)).toBe(99);
    expect(clampNumber(250, 1, 100)).toBe(100);
    expect(clampNumber(-3, 0, 100)).toBe(0);
    expect(clampNumber(Number.NaN, 1, 100)).toBe(1);
    expect(clampNumber(Number.POSITIVE_INFINITY, 0, 50)).toBe(50);
  });
});
