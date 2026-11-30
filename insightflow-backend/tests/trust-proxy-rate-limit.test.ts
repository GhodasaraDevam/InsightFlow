import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { EventEmitter } from "node:events";
import express, { type Express } from "express";
import app, { configureTrustProxy } from "../src/app.js";
import { createRateLimiter } from "../src/middlewares/rate-limit.middleware.js";

/**
 * In-memory HTTP simulator that executes Express handlers without opening TCP sockets.
 * Sets socket.remoteAddress so Express `req.ip` and `proxy-addr` evaluate trust-proxy rules accurately.
 */
function invokeExpressApp(
  targetApp: Express,
  options: {
    method?: string;
    url: string;
    headers?: Record<string, string>;
    remoteAddress?: string;
  }
): Promise<{ status: number; body: any }> {
  return new Promise((resolve) => {
    const socket = new EventEmitter() as any;
    socket.writable = true;
    socket.remoteAddress = options.remoteAddress ?? "127.0.0.1";
    socket.cork = () => {};
    socket.uncork = () => {};
    socket.destroy = () => {};
    socket.write = () => true;

    const req = new http.IncomingMessage(socket);
    req.method = options.method ?? "GET";
    req.url = options.url;
    req.headers = {
      host: "localhost",
      ...Object.fromEntries(
        Object.entries(options.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])
      ),
    };

    const res = new http.ServerResponse(req);
    res.assignSocket(socket);

    let rawBody = "";

    res.write = function (chunk: any, ..._args: any[]) {
      if (chunk) rawBody += chunk.toString();
      return true;
    };

    res.end = function (chunk?: any, ..._args: any[]) {
      if (chunk && typeof chunk !== "function") {
        rawBody += chunk.toString();
      }
      let body: any = {};
      try {
        body = JSON.parse(rawBody);
      } catch {
        body = rawBody;
      }
      resolve({ status: res.statusCode, body });
      return res;
    };

    targetApp(req as any, res as any, () => {
      resolve({ status: res.statusCode, body: rawBody });
    });
  });
}

describe("Milestone 8.2: Trusted Proxy & Rate-Limit IP Isolation Tests", () => {
  it("1. Exported app disables proxy trust by default when TRUST_PROXY_HOPS is unset/0", () => {
    assert.strictEqual(app.get("trust proxy"), false);
  });

  it("2. configureTrustProxy(app, 0) ignores X-Forwarded-For headers", async () => {
    const testApp = express();
    configureTrustProxy(testApp, 0);
    testApp.get("/ip", (req, res) => {
      res.status(200).json({ ip: req.ip });
    });

    const res = await invokeExpressApp(testApp, {
      url: "/ip",
      headers: { "X-Forwarded-For": "203.0.113.42" },
    });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.ip, "127.0.0.1");
  });

  it("3. configureTrustProxy(app, 1) derives the client IP from a single Caddy hop and resists spoofing", async () => {
    const testApp = express();
    configureTrustProxy(testApp, 1);
    testApp.get("/ip", (req, res) => {
      res.status(200).json({ ip: req.ip });
    });

    // Single hop: Caddy sets X-Forwarded-For to the real client IP
    const singleHopRes = await invokeExpressApp(testApp, {
      url: "/ip",
      headers: { "X-Forwarded-For": "203.0.113.42" },
    });

    assert.strictEqual(singleHopRes.status, 200);
    assert.strictEqual(singleHopRes.body.ip, "203.0.113.42");

    // Spoofed header: client sent "198.51.100.99", Caddy appended real client "203.0.113.42"
    const spoofedRes = await invokeExpressApp(testApp, {
      url: "/ip",
      headers: { "X-Forwarded-For": "198.51.100.99, 203.0.113.42" },
    });

    assert.strictEqual(spoofedRes.status, 200);
    assert.strictEqual(spoofedRes.body.ip, "203.0.113.42");
  });

  it("4. Rate limiter isolates limits per forwarded client IP behind 1 trusted proxy hop", async () => {
    const testApp = express();
    configureTrustProxy(testApp, 1);

    const limiter = createRateLimiter({
      limit: 2,
      windowMs: 60_000,
      message: "Too many requests",
      detailMessage: "Rate limit exceeded",
      skip: () => false,
    });

    testApp.post("/limited", limiter, (req, res) => {
      res.status(200).json({ ok: true, ip: req.ip });
    });

    // Client A makes 2 allowed requests
    const a1 = await invokeExpressApp(testApp, {
      method: "POST",
      url: "/limited",
      headers: { "X-Forwarded-For": "198.51.100.10" },
    });
    const a2 = await invokeExpressApp(testApp, {
      method: "POST",
      url: "/limited",
      headers: { "X-Forwarded-For": "198.51.100.10" },
    });
    assert.strictEqual(a1.status, 200);
    assert.strictEqual(a2.status, 200);

    // Client A's 3rd request is rate-limited
    const a3 = await invokeExpressApp(testApp, {
      method: "POST",
      url: "/limited",
      headers: { "X-Forwarded-For": "198.51.100.10" },
    });
    assert.strictEqual(a3.status, 429);
    assert.strictEqual(a3.body.success, false);

    // Client A cannot bypass the limit by prepending a spoofed X-Forwarded-For IP
    const aSpoofed = await invokeExpressApp(testApp, {
      method: "POST",
      url: "/limited",
      headers: { "X-Forwarded-For": "192.0.2.77, 198.51.100.10" },
    });
    assert.strictEqual(aSpoofed.status, 429);

    // Client B with a different forwarded IP is completely isolated and unaffected
    const b1 = await invokeExpressApp(testApp, {
      method: "POST",
      url: "/limited",
      headers: { "X-Forwarded-For": "198.51.100.20" },
    });
    const b2 = await invokeExpressApp(testApp, {
      method: "POST",
      url: "/limited",
      headers: { "X-Forwarded-For": "198.51.100.20" },
    });
    assert.strictEqual(b1.status, 200);
    assert.strictEqual(b1.body.ip, "198.51.100.20");
    assert.strictEqual(b2.status, 200);
  });
});
