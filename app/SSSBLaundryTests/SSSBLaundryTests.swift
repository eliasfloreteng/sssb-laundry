//
//  SSSBLaundryTests.swift
//  SSSBLaundryTests
//
//  Created by Elias Floreteng on 2026-04-28.
//

import Foundation
import Testing
@testable import SSSBLaundry

struct BookingRulesTests {
    private let now = ISO8601DateFormatter().date(from: "2026-10-31T12:00:00Z")!

    private func slot(_ startAt: String, _ groups: TimeslotGroup...) -> Timeslot {
        Timeslot(
            id: "x",
            startAt: startAt,
            endAt: startAt,
            localDate: String(startAt.prefix(10)),
            startTime: "11:00",
            endTime: "13:30",
            spansMidnight: false,
            groups: groups
        )
    }

    private let underWay = "2026-10-31T11:00:00Z"
    private let ahead = "2026-11-01T06:00:00Z"

    @Test func aFreeSessionUnderWayIsBookableWhileAptusOffersTheButton() {
        let group = TimeslotGroup(groupId: 1, status: .bookable, canBook: true, canCancel: false)
        let timeslot = slot(underWay, group)
        #expect(group.restriction(in: timeslot, asOf: now) == nil)
        #expect(timeslot.actionableGroups(hidden: [], asOf: now) == [group])
        // Too late to wait for, though: nobody else's booking is in the way.
        #expect(!group.canCallDibs(in: timeslot, asOf: now))
    }

    @Test func aFreeSessionUnderWayWithoutTheButtonIsTooLate() {
        let group = TimeslotGroup(groupId: 1, status: .bookable, canBook: false, canCancel: false)
        let timeslot = slot(underWay, group)
        #expect(group.restriction(in: timeslot, asOf: now) == .started)
        #expect(group.restriction(in: timeslot, asOf: now)?.label(for: group.status) == "Too late")
        #expect(!group.canCallDibs(in: timeslot, asOf: now))
    }

    @Test func aRunningSessionOfYourOwnIsNeverReleased() {
        let group = TimeslotGroup(groupId: 1, status: .own, canBook: false, canCancel: true)
        #expect(group.restriction(in: slot(underWay, group), asOf: now) == .started)
    }

    @Test func takenWinsOverStarted() {
        let group = TimeslotGroup(groupId: 1, status: .unavailable, canBook: false, canCancel: false)
        #expect(group.restriction(in: slot(underWay, group), asOf: now) == .taken)
    }

    @Test func aFreeGroupPastTheLimitCanBeLinedUpFor() {
        let group = TimeslotGroup(groupId: 1, status: .bookable, canBook: false, canCancel: false)
        let timeslot = slot(ahead, group)
        #expect(group.restriction(in: timeslot, asOf: now) == .notBookable)
        #expect(group.canCallDibs(in: timeslot, asOf: now))
    }

    @Test func aFreeSlotPastTheLimitCanBeLinedUpDespiteItsButton() {
        let group = TimeslotGroup(groupId: 1, status: .bookable, canBook: true, canCancel: false)
        let free = slot(ahead, group)
        #expect(!group.canCallDibs(in: free, asOf: now))
        let marked = free.markedPastLimit(asOf: now)
        #expect(marked.freePastLimitGroups(hidden: [], asOf: now).map(\.groupId) == [1])
        // Still bookable by the rules, so dibs being off changes nothing.
        #expect(marked.groups[0].restriction(in: marked, asOf: now) == nil)
    }

    @Test func theLimitReachesNeitherAHeldNorARunningSlot() {
        let free = TimeslotGroup(groupId: 1, status: .bookable, canBook: true, canCancel: false)
        let own = TimeslotGroup(groupId: 2, status: .own, canBook: false, canCancel: true)
        #expect(!slot(ahead, free, own).markedPastLimit(asOf: now).groups[0].isFreePastLimit)
        #expect(!slot(underWay, free).markedPastLimit(asOf: now).groups[0].isFreePastLimit)
    }

    @Test func theLimitIsTheMaximumOrAStandingRefusal() {
        let a = Date(timeIntervalSince1970: 1), b = Date(timeIntervalSince1970: 2)
        #expect(BookingRules.isAtSessionLimit(ahead: [a, b], maximum: 2, refusedWith: nil))
        #expect(!BookingRules.isAtSessionLimit(ahead: [a], maximum: 2, refusedWith: nil))
        #expect(BookingRules.isAtSessionLimit(ahead: [a, b], maximum: nil, refusedWith: [a]))
        // One of them started or was cancelled: there is room again.
        #expect(!BookingRules.isAtSessionLimit(ahead: [b], maximum: nil, refusedWith: [a, b]))
        #expect(!BookingRules.isAtSessionLimit(ahead: [a, b], maximum: nil, refusedWith: nil))
    }

    @Test func anUnreadableStartNeverBlocksABooking() {
        #expect(!slot("not a date").hasStarted(asOf: now))
    }
}
