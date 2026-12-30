import { describe, expect, it } from "bun:test";
import { isLimitFeedback, parseCategories, parseGroups } from "../src/aptus-client.js";

describe("session limit feedback", () => {
  it("knows Aptus's refusal from its other answers", () => {
    expect(isLimitFeedback("Ett fel har inträffat. Max antal framtida bokningar överskridet.")).toBe(true);
    expect(isLimitFeedback("Ditt valda pass måndag 18 januari 02:00-04:00 är bokat.")).toBe(false);
    expect(isLimitFeedback(undefined)).toBe(false);
  });
});

describe("robust parser patterns", () => {
  it("parses categories when LoadLocationGroupDialog includes extra args", () => {
    const html = `
      <button class="bookingNavigation" type="button"
        onclick="LoadLocationGroupDialog('35', '2026-04-29')">
        Laundry
      </button>
    `;

    const categories = parseCategories(html);
    expect(categories).toEqual([{ id: 35, name: "Laundry" }]);
  });

  it("parses booking groups when onclick includes query params", () => {
    const html = `
      <button class="bookingNavigation" type="button" aria-label="Grupp 1"
        onclick="document.location.href='/AptusPortal/CustomerBooking/BookingCalendarOverview?bookingGroupId=162&passDate=2026-05-03'">
        <table><tr><td></td><td>Jerum 21 Tvättstuga<br>Grupp 1</td></tr></table>
      </button>
    `;

    const groups = parseGroups(html);
    expect(groups).toEqual([{ id: 162, location: "Jerum 21 Tvättstuga", name: "Grupp 1" }]);
  });
});
