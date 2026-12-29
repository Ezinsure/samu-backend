import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { StockItemType, UserRole } from "@prisma/client";
import { createApp } from "../../src/app.js";
import { ACCESS_COOKIE } from "../../src/lib/cookies.js";
import { prisma } from "../../src/lib/prisma.js";
import { signAccessToken } from "../../src/lib/tokens.js";
import type { AuthUser } from "../../src/types/express.js";
import {
  createRouterType,
  createSoldRouter,
  createUnit,
  createUser,
} from "./support/factories.js";

/** The endpoints as a browser reaches them: login, roles, limits, errors. */

let server: Server;
let baseUrl: string;
let router: StockItemType;

beforeAll(async () => {
  server = createApp().listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}/api/v1/stock/replacements`;
});

afterAll(() => {
  server.close();
});

beforeEach(async () => {
  router = await createRouterType();
});

async function request(
  user: AuthUser | null,
  path: string,
  options: { body?: unknown; headers?: Record<string, string> } = {},
) {
  const cookie = user
    ? `${ACCESS_COOKIE}=${signAccessToken({
        sub: user.id,
        role: user.role,
        email: user.email,
      })}`
    : "";
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.body ? "POST" : "GET",
    headers: {
      cookie,
      "content-type": "application/json",
      ...options.headers,
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  return {
    status: response.status,
    headers: response.headers,
    body: (await response.json()) as any,
  };
}

describe("access", () => {
  it("requires a login", async () => {
    expect((await request(null, "/lookup?serial=OLD123")).status).toBe(401);
    expect((await request(null, "", { body: {} })).status).toBe(401);
  });

  it.each<[UserRole, number]>([
    ["ADMIN", 200],
    ["TERRITORY_COORDINATOR", 200],
    ["COMMUNITY_OPPORTUNITY_ASSOCIATE", 200],
    ["OPERATIONS_MANAGER", 403],
    ["MD_VIEWER", 403],
    ["IREMBO_PARTNER", 403],
    ["AGENT", 403],
  ])("%s gets %i on lookup", async (role, status) => {
    const user = await createUser(role);
    const response = await request(user, "/lookup?serial=OLD123");
    expect(response.status).toBe(status);
  });
});

describe("requests", () => {
  it("completes a swap once, however often it is sent", async () => {
    const seller = await createUser();
    const { unit: old } = await createSoldRouter({ type: router, seller });
    const fresh = await createUnit({ type: router, holder: seller });
    const send = () =>
      request(seller, "", {
        // Serials are cleaned up exactly as everywhere else in stock.
        body: {
          newUnitId: fresh.id,
          oldSerial: ` ${old.serial.toLowerCase()} `,
          reason: "no_signal",
        },
        headers: { "idempotency-key": "browser-key-1" },
      });

    const first = await send();
    const second = await send();

    expect(first.status).toBe(201);
    expect(first.body.data).toMatchObject({
      newUnit: { serial: fresh.serial, status: "sold" },
      oldUnit: { serial: old.serial, status: "damaged" },
    });
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(await prisma.deviceReplacement.count()).toBe(1);
  });

  it("says which field needs attention", async () => {
    const seller = await createUser();
    const fresh = await createUnit({ type: router, holder: seller });
    const base = { newUnitId: fresh.id, oldSerial: "OLD123" };

    const noExplanation = await request(seller, "", {
      body: { ...base, reason: "other" },
    });
    expect(noExplanation.status).toBe(400);
    expect(noExplanation.body.error.details.fieldErrors).toHaveProperty("note");

    const noClient = await request(seller, "", {
      body: { ...base, reason: "no_power" },
    });
    expect(noClient.status).toBe(400);
    expect(noClient.body.error.details.fieldErrors).toHaveProperty("client");
  });

  it("does not let browsers store client details", async () => {
    const user = await createUser();
    const response = await request(user, "/lookup?serial=OLD123");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("limits lookups per person", async () => {
    const [busy, other] = [await createUser(), await createUser()];
    for (let i = 0; i < 60; i += 1) {
      await request(busy, "/lookup?serial=OLD123");
    }
    expect((await request(busy, "/lookup?serial=OLD123")).status).toBe(429);
    // Same address, different person: not affected.
    expect((await request(other, "/lookup?serial=OLD123")).status).toBe(200);
  });
});
