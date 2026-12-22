import { describe, expect, it } from "bun:test";
import { Store } from "../src/db.js";
import { PushService, activeOffsets, buildFcmData, buildLabels, buildPayload, leadUnit } from "../src/notifications.js";
import { classify as classifyFcm, type FcmClient } from "../src/fcm.js";
import type { AptusClient } from "../src/aptus-client.js";
import type { ApnsClient } from "../src/apns.js";
import type { TimeslotsResponse } from "../src/types.js";

const TOKEN_A = "a".repeat(64);
const TOKEN_B = "b".repeat(64);

function memoryStore(): Store {
  return new Store(":memory:");
}

/** A week response holding `own` groups on one timeslot. */
function week(args: {
  fromDate: string;
  toDate: string;
  startAt?: string;
  endAt?: string;
  ownGroups?: number[];
}): TimeslotsResponse {
  const { startAt, endAt, ownGroups = [] } = args;
  return {
    week: { fromDate: args.fromDate, toDate: args.toDate, timezone: "Europe/Stockholm" },
    groups: [
      { id: 162, location: "Domus", name: "Grupp 1" },
      { id: 163, location: "Domus", name: "Grupp 2" }
    ],
    timeslots:
      startAt && endAt
        ? [
            {
              id: "ts_x",
              startAt,
              endAt,
              localDate: startAt.slice(0, 10),
              startTime: "07:00",
              endTime: "10:00",
              spansMidnight: false,
              groups: [162, 163].map((groupId) => ({
                groupId,
                status: ownGroups.includes(groupId) ? ("own" as const) : ("bookable" as const),
                canBook: !ownGroups.includes(groupId),
                canCancel: ownGroups.includes(groupId)
              }))
            }
          ]
        : []
  };
}

function service(args: {
  store: Store;
  responses: TimeslotsResponse[] | (() => never);
  sent?: unknown[];
  fcmSent?: unknown[];
}): PushService {
  const responses = args.responses;
  let call = 0;
  const aptus = {
    listTimeslots: async () => {
      if (typeof responses === "function") return responses();
      const response = responses[Math.min(call, responses.length - 1)]!;
      call += 1;
      return response;
    }
  } as unknown as AptusClient;

  const apns = {
    send: async (request: unknown) => {
      args.sent?.push(request);
      return { kind: "sent" as const };
    },
    close: () => {}
  } as unknown as ApnsClient;

  const fcm = {
    send: async (request: unknown) => {
      args.fcmSent?.push(request);
      return { kind: "sent" as const };
    }
  } as unknown as FcmClient;

  return new PushService({ store: args.store, aptus, apns, fcm, pollWeeks: 1 });
}

/** Start far enough out that every alert offset is still in the future. */
function futureSlot() {
  const start = new Date(Date.now() + 30 * 24 * 3600 * 1000);
  start.setUTCMinutes(0, 0, 0);
  const end = new Date(start.getTime() + 3 * 3600 * 1000);
  return { startAt: start.toISOString(), endAt: end.toISOString() };
}

describe("alert offsets", () => {
  it("drops nulls and duplicates, keeping order", () => {
    expect(activeOffsets({ alertMinutes: 10, secondAlertMinutes: 10 } as never)).toEqual([10]);
    expect(activeOffsets({ alertMinutes: null, secondAlertMinutes: 60 } as never)).toEqual([60]);
    expect(activeOffsets({ alertMinutes: 0, secondAlertMinutes: null } as never)).toEqual([0]);
  });
});

describe("lead units", () => {
  it("picks the coarsest whole unit", () => {
    expect(leadUnit(5)).toEqual({ count: 5, unit: "minute" });
    expect(leadUnit(60)).toEqual({ count: 1, unit: "hour" });
    expect(leadUnit(120)).toEqual({ count: 2, unit: "hour" });
    expect(leadUnit(1440)).toEqual({ count: 1, unit: "day" });
    expect(leadUnit(10080)).toEqual({ count: 1, unit: "week" });
  });
});

describe("payloads", () => {
  const labels = buildLabels({
    startAt: "2026-05-04T07:00:00.000+02:00",
    endAt: "2026-05-04T10:00:00.000+02:00",
    groups: [{ groupId: 162, groupName: "Grupp 1", location: "Domus" }]
  });

  type LocAps = {
    aps: {
      alert: {
        "title-loc-key": string;
        "title-loc-args"?: string[];
        "loc-key": string;
        "loc-args": string[];
      };
      "interruption-level"?: string;
    };
  };

  it("names the lead time and the grace warning as keys the app translates", () => {
    const payload = buildPayload(
      { kind: "reminder", startAt: "2026-05-04T07:00:00.000+02:00", endAt: "2026-05-04T10:00:00.000+02:00", groupIds: "162", offsetMinutes: 10 },
      labels,
      [162]
    ) as LocAps;

    expect(payload.aps.alert["title-loc-key"]).toBe("notification.title.in.minutes");
    expect(payload.aps.alert["title-loc-args"]).toEqual(["10"]);
    // The day and time are data, so they still travel as a finished string.
    expect(payload.aps.alert["loc-key"]).toBe("notification.body.machines.activate");
    expect(payload.aps.alert["loc-args"]).toEqual(["Mon 4 May 07:00–10:00", "Grupp 1"]);
    expect(payload.aps["interruption-level"]).toBe("time-sensitive");
  });

  it("uses the singular key when the lead time is one whole unit", () => {
    const payload = buildPayload(
      { kind: "reminder", startAt: "2026-05-04T07:00:00.000+02:00", endAt: "2026-05-04T10:00:00.000+02:00", groupIds: "162", offsetMinutes: 60 },
      labels,
      [162]
    ) as LocAps;

    expect(payload.aps.alert["title-loc-key"]).toBe("notification.title.in.hour");
    expect(payload.aps.alert["title-loc-args"]).toEqual(["1"]);
  });

  it("fires with no lead time at all when the alert is set to the start", () => {
    const payload = buildPayload(
      { kind: "reminder", startAt: "2026-05-04T07:00:00.000+02:00", endAt: "2026-05-04T10:00:00.000+02:00", groupIds: "162", offsetMinutes: 0 },
      labels,
      [162]
    ) as LocAps;

    expect(payload.aps.alert["title-loc-key"]).toBe("notification.title.startsNow");
    expect(payload.aps.alert["title-loc-args"]).toBeUndefined();
  });

  it("omits the grace warning on far-out alerts", () => {
    const payload = buildPayload(
      { kind: "reminder", startAt: "2026-05-04T07:00:00.000+02:00", endAt: "2026-05-04T10:00:00.000+02:00", groupIds: "162", offsetMinutes: 1440 },
      labels,
      [162]
    ) as LocAps;

    expect(payload.aps.alert["title-loc-key"]).toBe("notification.title.in.day");
    expect(payload.aps.alert["loc-key"]).toBe("notification.body.machines");
  });

  it("leaves the machines out of the body when the slot has none", () => {
    const payload = buildPayload(
      { kind: "new_booking", startAt: "2026-05-04T07:00:00.000+02:00", endAt: "2026-05-04T10:00:00.000+02:00", groupIds: "162", offsetMinutes: null },
      { ...labels, machines: [] },
      [162]
    ) as LocAps;

    expect(payload.aps.alert["title-loc-key"]).toBe("notification.title.newBooking");
    expect(payload.aps.alert["loc-key"]).toBe("notification.body");
    expect(payload.aps.alert["loc-args"]).toEqual(["Mon 4 May 07:00–10:00"]);
  });

  it("makes a retraction silent, so it only takes a notification away", () => {
    const payload = buildPayload(
      { kind: "cancelled", startAt: "2026-05-04T07:00:00.000+02:00", endAt: "2026-05-04T10:00:00.000+02:00", groupIds: "162", offsetMinutes: null },
      labels,
      [162]
    ) as { aps: Record<string, unknown>; kind: string; startAt: string };

    expect(payload.aps).toEqual({ "content-available": 1 });
    expect(payload.kind).toBe("cancelled");
    // The app matches its delivered notifications on this.
    expect(payload.startAt).toBe("2026-05-04T07:00:00.000+02:00");
  });

  it("regenerates the timeslot id rather than persisting one", () => {
    const payload = buildPayload(
      { kind: "new_booking", startAt: "2026-05-04T07:00:00.000+02:00", endAt: "2026-05-04T10:00:00.000+02:00", groupIds: "162", offsetMinutes: null },
      labels,
      [162]
    ) as { timeslotId: string; aps: Record<string, unknown> };

    expect(payload.timeslotId.startsWith("ts_")).toBe(true);
    expect(payload.aps["interruption-level"]).toBeUndefined();
  });
});

describe("polling", () => {
  it("schedules both alert offsets for a newly seen booking", async () => {
    const store = memoryStore();
    const slot = futureSlot();
    store.upsertDevice({
      token: TOKEN_A,
      objectId: "obj",
      environment: "sandbox",
      enabled: true,
      alertMinutes: 10,
      secondAlertMinutes: 1440
    });
    // First poll establishes the baseline; the booking arrives on the second.
    const push = service({ store, responses: [week({ fromDate: "2026-05-04", toDate: "2026-05-10" })] });
    await push.pollObject("obj");

    const push2 = service({
      store,
      responses: [week({ fromDate: "2026-05-04", toDate: "2026-05-10", ...slot, ownGroups: [162] })]
    });
    await push2.pollObject("obj");

    const due = store.dueNotifications(2 ** 31);
    expect(due.filter((d) => d.kind === "reminder").map((d) => d.offsetMinutes).sort()).toEqual([10, 1440]);
  });

  it("does not announce bookings that already existed on the first poll", async () => {
    const store = memoryStore();
    const slot = futureSlot();
    store.upsertDevice({
      token: TOKEN_A, objectId: "obj", environment: "sandbox", enabled: true,
      alertMinutes: 10, secondAlertMinutes: null
    });
    const push = service({
      store,
      responses: [week({ fromDate: "2026-05-04", toDate: "2026-05-10", ...slot, ownGroups: [162] })]
    });
    await push.pollObject("obj");

    expect(store.dueNotifications(2 ** 31).some((d) => d.kind === "new_booking")).toBe(false);
  });

  it("announces a roommate's booking to every device except the one that made it", async () => {
    const store = memoryStore();
    const slot = futureSlot();
    for (const token of [TOKEN_A, TOKEN_B]) {
      store.upsertDevice({
        token, objectId: "obj", environment: "sandbox", enabled: true,
        alertMinutes: 10, secondAlertMinutes: null
      });
    }
    const baseline = service({ store, responses: [week({ fromDate: "2026-05-04", toDate: "2026-05-10" })] });
    await baseline.pollObject("obj");

    const push = service({
      store,
      responses: [week({ fromDate: "2026-05-04", toDate: "2026-05-10", ...slot, ownGroups: [162] })]
    });
    push.onBooked("obj", slot.startAt, slot.endAt, [162], TOKEN_A);
    await push.pollObject("obj");

    const announcements = store.dueNotifications(2 ** 31).filter((d) => d.kind === "new_booking");
    expect(announcements.map((a) => a.token)).toEqual([TOKEN_B]);
  });

  it("leaves stored bookings alone when the upstream fetch fails", async () => {
    const store = memoryStore();
    const slot = futureSlot();
    store.upsertDevice({
      token: TOKEN_A, objectId: "obj", environment: "sandbox", enabled: true,
      alertMinutes: 10, secondAlertMinutes: null
    });
    const ok = service({
      store,
      responses: [week({ fromDate: "2026-05-04", toDate: "2026-05-10", ...slot, ownGroups: [162] })]
    });
    await ok.pollObject("obj");
    expect(store.knownBookings("obj")).toHaveLength(1);

    const broken = service({
      store,
      responses: () => {
        throw new Error("upstream down");
      }
    });
    await broken.pollObject("obj");

    expect(store.knownBookings("obj")).toHaveLength(1);
    expect(store.dueNotifications(2 ** 31).length).toBeGreaterThan(0);
  });

  it("survives a device being dropped while the upstream fetch is in flight", async () => {
    const store = memoryStore();
    const slot = futureSlot();
    for (const token of [TOKEN_A, TOKEN_B]) {
      store.upsertDevice({
        token, objectId: "obj", environment: "sandbox", enabled: true,
        alertMinutes: 10, secondAlertMinutes: null
      });
    }
    // The sender drops a token APNs rejected while the scrape is running.
    const aptus = {
      listTimeslots: async () => {
        store.deleteDevice(TOKEN_B);
        return week({ fromDate: "2026-05-04", toDate: "2026-05-10", ...slot, ownGroups: [162] });
      }
    } as unknown as AptusClient;
    const push = new PushService({ store, aptus, apns: null, pollWeeks: 1 });

    await push.pollObject("obj");

    expect(store.dueNotifications(2 ** 31).map((d) => d.token)).toEqual([TOKEN_A]);
  });

  it("drops a booking and its pending reminders once it disappears", async () => {
    const store = memoryStore();
    const slot = futureSlot();
    store.upsertDevice({
      token: TOKEN_A, objectId: "obj", environment: "sandbox", enabled: true,
      alertMinutes: 10, secondAlertMinutes: null
    });
    const push = service({
      store,
      responses: [week({ fromDate: "2026-05-04", toDate: "2026-05-10", ...slot, ownGroups: [162] })]
    });
    await push.pollObject("obj");
    expect(store.dueNotifications(2 ** 31)).not.toHaveLength(0);

    const gone = service({ store, responses: [week({ fromDate: "2026-05-04", toDate: "2026-05-10" })] });
    await gone.pollObject("obj");

    expect(store.knownBookings("obj")).toHaveLength(0);
    expect(store.dueNotifications(2 ** 31)).toHaveLength(0);
  });

  it("rebuilds reminders when the alert offsets change", async () => {
    const store = memoryStore();
    const slot = futureSlot();
    store.upsertDevice({
      token: TOKEN_A, objectId: "obj", environment: "sandbox", enabled: true,
      alertMinutes: 10, secondAlertMinutes: null
    });
    const push = service({
      store,
      responses: [week({ fromDate: "2026-05-04", toDate: "2026-05-10", ...slot, ownGroups: [162] })]
    });
    await push.pollObject("obj");

    push.registerDevice({
      token: TOKEN_A, objectId: "obj", environment: "sandbox", enabled: true,
      alertMinutes: 60, secondAlertMinutes: null
    });

    const offsets = store.dueNotifications(2 ** 31).filter((d) => d.kind === "reminder").map((d) => d.offsetMinutes);
    expect(offsets).toEqual([60]);
  });

  it("skips alert offsets that already passed", async () => {
    const store = memoryStore();
    const start = new Date(Date.now() + 20 * 60 * 1000);
    const slot = { startAt: start.toISOString(), endAt: new Date(start.getTime() + 3 * 3600 * 1000).toISOString() };
    store.upsertDevice({
      token: TOKEN_A, objectId: "obj", environment: "sandbox", enabled: true,
      alertMinutes: 10, secondAlertMinutes: 1440
    });
    const push = service({
      store,
      responses: [week({ fromDate: "2026-05-04", toDate: "2026-05-10", ...slot, ownGroups: [162] })]
    });
    await push.pollObject("obj");

    const offsets = store.dueNotifications(2 ** 31).filter((d) => d.kind === "reminder").map((d) => d.offsetMinutes);
    expect(offsets).toEqual([10]);
  });
});

describe("sending", () => {
  it("marks a delivered notification as sent so it never repeats", async () => {
    const store = memoryStore();
    const slot = futureSlot();
    const sent: unknown[] = [];
    store.upsertDevice({
      token: TOKEN_A, objectId: "obj", environment: "sandbox", enabled: true,
      alertMinutes: 0, secondAlertMinutes: null
    });
    const push = service({
      store,
      responses: [week({ fromDate: "2026-05-04", toDate: "2026-05-10", ...slot, ownGroups: [162] })],
      sent
    });
    await push.pollObject("obj");
    store.enqueue({
      token: TOKEN_A, kind: "reminder", objectId: "obj",
      startAt: slot.startAt, endAt: slot.endAt, groupIds: [162],
      labels: { machines: ["Grupp 1"], location: "Domus", dayLabel: "Mon 4 May", startTime: "07:00", endTime: "10:00" },
      offsetMinutes: 5, fireAt: 1
    });

    await push.sendDue();

    expect(sent).toHaveLength(1);
    expect(store.dueNotifications()).toHaveLength(0);
  });
});

describe("environment correction", () => {
  it("remembers the environment a token was actually delivered in", async () => {
    const store = memoryStore();
    const slot = futureSlot();
    store.upsertDevice({
      token: TOKEN_A, objectId: "obj", environment: "production", enabled: true,
      alertMinutes: 0, secondAlertMinutes: null
    });
    store.enqueue({
      token: TOKEN_A, kind: "reminder", objectId: "obj",
      startAt: slot.startAt, endAt: slot.endAt, groupIds: [162],
      labels: { machines: ["Grupp 1"], location: "Domus", dayLabel: "Mon 4 May", startTime: "07:00", endTime: "10:00" },
      offsetMinutes: 5, fireAt: 1
    });
    const apns = {
      send: async () => ({ kind: "sent" as const, environment: "sandbox" as const }),
      close: () => {}
    } as unknown as ApnsClient;
    const push = new PushService({ store, aptus: {} as AptusClient, apns });

    await push.sendDue();

    expect(store.dueNotifications()).toHaveLength(0);
    expect(store.getDevice(TOKEN_A)?.environment).toBe("sandbox");

    // The app repeats its wrong guess on every launch.
    push.registerDevice({
      token: TOKEN_A, objectId: "obj", environment: "production", enabled: true,
      alertMinutes: 15, secondAlertMinutes: null
    });
    expect(store.getDevice(TOKEN_A)).toMatchObject({ environment: "sandbox", alertMinutes: 15 });
  });
});

describe("android", () => {
  const FCM_TOKEN = "f".repeat(20) + ":APA91b" + "x".repeat(140);
  const labels = { machines: ["Grupp 1", "Grupp 2"], location: "Domus", dayLabel: "Mon 4 May", startTime: "07:00", endTime: "10:00" };

  it("sends an Android device's pushes through FCM, not APNs", async () => {
    const store = memoryStore();
    const slot = futureSlot();
    const sent: unknown[] = [];
    const fcmSent: unknown[] = [];
    store.upsertDevice({
      token: FCM_TOKEN, objectId: "obj", platform: "android", environment: "production", enabled: true,
      alertMinutes: 0, secondAlertMinutes: null
    });
    const push = service({ store, responses: [week({ fromDate: "2026-05-04", toDate: "2026-05-10", ...slot, ownGroups: [162] })], sent, fcmSent });
    await push.pollObject("obj");
    store.enqueue({
      token: FCM_TOKEN, kind: "reminder", objectId: "obj",
      startAt: slot.startAt, endAt: slot.endAt, groupIds: [162],
      labels, offsetMinutes: 30, fireAt: 1
    });

    await push.sendDue();

    expect(sent).toHaveLength(0);
    expect(fcmSent).toHaveLength(1);
    const request = fcmSent[0] as { token: string; data: Record<string, string>; collapseKey: string; expiration: number };
    expect(request.token).toBe(FCM_TOKEN);
    expect(request.data).toMatchObject({ kind: "reminder", offsetMinutes: "30", groupIds: "162", startAt: slot.startAt });
    expect(request.collapseKey).toStartWith("booking.");
    // Never delivered after the booking would have been released.
    expect(request.expiration).toBe(Math.floor(Date.parse(slot.startAt) / 1000) + 15 * 60);
    expect(store.dueNotifications()).toHaveLength(0);
  });

  it("knows which platforms it has credentials for", () => {
    const store = memoryStore();
    const push = new PushService({ store, aptus: {} as AptusClient, apns: null, fcm: {} as FcmClient });
    expect(push.supports("android")).toBe(true);
    expect(push.supports("ios")).toBe(false);
  });

  it("carries the booking as plain strings", () => {
    const row = { kind: "reminder" as const, startAt: "2026-05-04T07:00:00+02:00", endAt: "2026-05-04T10:00:00+02:00", offsetMinutes: 60 };
    const data = buildFcmData(row, labels, [162, 163]);
    expect(data).toMatchObject({
      kind: "reminder", startAt: row.startAt, endAt: row.endAt, groupIds: "162,163",
      machines: "Grupp 1, Grupp 2", location: "Domus", offsetMinutes: "60"
    });
    expect(data.timeslotId).toBeString();
    for (const value of Object.values(data)) expect(value).toBeString();
  });

  it("names the booking a dibs gave up, and leaves a new booking without an offset", () => {
    const dibs = buildFcmData(
      { kind: "dibs_won", startAt: "2026-05-04T07:00:00+02:00", endAt: "2026-05-04T10:00:00+02:00", offsetMinutes: 5 },
      { ...labels, replaced: "Tue 5 May 07:00", replacedStartAt: "2026-05-05T07:00:00+02:00" },
      [162]
    );
    expect(dibs).toMatchObject({ kind: "dibs_won", offsetMinutes: "5", replacedStartAt: "2026-05-05T07:00:00+02:00" });

    const announced = buildFcmData(
      { kind: "new_booking", startAt: "2026-05-04T07:00:00+02:00", endAt: "2026-05-04T10:00:00+02:00", offsetMinutes: null },
      labels,
      [162]
    );
    expect(announced.offsetMinutes).toBeUndefined();
    expect(announced.replacedStartAt).toBeUndefined();
  });

  it("sends only what a take-down needs", () => {
    const data = buildFcmData(
      { kind: "cancelled", startAt: "2026-05-04T07:00:00+02:00", endAt: "2026-05-04T10:00:00+02:00", offsetMinutes: null },
      labels,
      [162]
    );
    expect(Object.keys(data).sort()).toEqual(["endAt", "groupIds", "kind", "startAt", "timeslotId"]);
  });

  it("tells a dead token from a failure worth retrying", () => {
    const error = (status: string, code: string, message = "x") =>
      JSON.stringify({ error: { status, message, details: [{ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode: code }] } });
    expect(classifyFcm(404, error("NOT_FOUND", "UNREGISTERED")).kind).toBe("unregistered");
    expect(classifyFcm(403, error("PERMISSION_DENIED", "SENDER_ID_MISMATCH")).kind).toBe("unregistered");
    expect(classifyFcm(400, error("INVALID_ARGUMENT", "INVALID_ARGUMENT", "The registration token is not a valid FCM registration token")).kind).toBe("unregistered");
    expect(classifyFcm(400, error("INVALID_ARGUMENT", "INVALID_ARGUMENT", "Invalid value at 'message.data'"))).toMatchObject({ kind: "failed", retryable: false });
    expect(classifyFcm(503, error("UNAVAILABLE", "UNAVAILABLE"))).toMatchObject({ kind: "failed", retryable: true });
    expect(classifyFcm(429, error("RESOURCE_EXHAUSTED", "QUOTA_EXCEEDED"))).toMatchObject({ kind: "failed", retryable: true });
    expect(classifyFcm(502, "<html>Bad gateway</html>")).toMatchObject({ kind: "failed", retryable: true });
  });

  it("defaults devices stored before Android had push to iOS", () => {
    const store = memoryStore();
    store.upsertDevice({ token: TOKEN_A, objectId: "obj", environment: "sandbox", enabled: true, alertMinutes: 0, secondAlertMinutes: null });
    expect(store.getDevice(TOKEN_A)?.platform).toBe("ios");
  });
});

describe("retractions", () => {
  /** Puts a booking in the store with one reminder already delivered for it. */
  async function delivered(store: Store, slot: { startAt: string; endAt: string }, sent: unknown[]) {
    store.upsertDevice({
      token: TOKEN_A, objectId: "obj", environment: "sandbox", enabled: true,
      alertMinutes: 10, secondAlertMinutes: null
    });
    const push = service({
      store,
      responses: [
        week({ fromDate: "2026-05-04", toDate: "2026-05-10", ...slot, ownGroups: [162] }),
        week({ fromDate: "2026-05-04", toDate: "2026-05-10" })
      ],
      sent
    });
    await push.pollObject("obj");
    store.enqueue({
      token: TOKEN_A, kind: "reminder", objectId: "obj",
      startAt: slot.startAt, endAt: slot.endAt, groupIds: [162],
      labels: { machines: ["Grupp 1"], location: "Domus", dayLabel: "Mon 4 May", startTime: "07:00", endTime: "10:00" },
      offsetMinutes: 5, fireAt: 1
    });
    await push.sendDue();
    sent.length = 0;
    return push;
  }

  /** A retraction sends itself off without being waited for; let it land. */
  const settle = () => Bun.sleep(1);

  it("asks the phone to take down a reminder it already received", async () => {
    const store = memoryStore();
    const slot = futureSlot();
    const sent: unknown[] = [];
    const push = await delivered(store, slot, sent);

    push.onCancelled("obj", slot.startAt, [162]);
    await settle();

    expect(sent).toHaveLength(1);
    const request = sent[0] as { token: string; pushType: string; priority: number; payload: { kind: string; startAt: string } };
    expect(request.token).toBe(TOKEN_A);
    expect(request.pushType).toBe("background");
    expect(request.priority).toBe(5);
    expect(request.payload.kind).toBe("cancelled");
    expect(request.payload.startAt).toBe(slot.startAt);
  });

  it("retracts a booking that disappeared upstream", async () => {
    const store = memoryStore();
    const slot = futureSlot();
    const sent: unknown[] = [];
    await delivered(store, slot, sent);

    const gone = service({
      store,
      responses: [week({ fromDate: "2026-05-04", toDate: "2026-05-10" })],
      sent
    });
    await gone.pollObject("obj");
    await settle();

    expect(sent).toHaveLength(1);
    expect((sent[0] as { payload: { kind: string } }).payload.kind).toBe("cancelled");
  });

  it("retracts once, however often the cancellation is seen", async () => {
    const store = memoryStore();
    const slot = futureSlot();
    const sent: unknown[] = [];
    const push = await delivered(store, slot, sent);

    push.onCancelled("obj", slot.startAt, [162]);
    await settle();
    push.onCancelled("obj", slot.startAt, [162]);
    await settle();

    expect(sent).toHaveLength(1);
    expect(store.dueNotifications(2 ** 31)).toHaveLength(0);
  });

  it("leaves a slot alone when only one of its groups is cancelled", async () => {
    const store = memoryStore();
    const slot = futureSlot();
    const sent: unknown[] = [];
    store.upsertDevice({
      token: TOKEN_A, objectId: "obj", environment: "sandbox", enabled: true,
      alertMinutes: 10, secondAlertMinutes: null
    });
    const push = service({
      store,
      responses: [week({ fromDate: "2026-05-04", toDate: "2026-05-10", ...slot, ownGroups: [162, 163] })],
      sent
    });
    await push.pollObject("obj");

    push.onCancelled("obj", slot.startAt, [163]);

    expect(store.dueNotifications(2 ** 31).some((d) => d.kind === "cancelled")).toBe(false);
  });
});
