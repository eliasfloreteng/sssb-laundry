//
//  BookingRules.swift
//  SSSBLaundry
//

import Foundation

/// What Aptus refuses, and what SSSB merely publishes. Two kinds of rule, and
/// the app treats them differently on purpose.
///
/// **What upstream cannot do at all.** Aptus renders a book button only for a
/// timeslot it is prepared to book, and an unbook link only for a booking it is
/// prepared to release. The API mirrors those two as `canBook` / `canCancel`,
/// and without one it answers `not_bookable` / `NOT_CANCELLABLE` without ever
/// asking the portal. A free timeslot that has already started is still the
/// portal's to judge: it keeps the book button on a session that is under way,
/// so the app follows the button rather than the clock. A session that is
/// already running is never released. The app blocks these outright — there
/// is nothing to send.
///
/// **What SSSB publishes.** The per-room maximum in `LaundryRooms` is a number
/// off a web page, counted against a week list that may be minutes old and
/// against bookings Aptus may already have auto-released. The app says what it
/// counts and lets Aptus have the last word — a booking that no longer exists
/// upstream must never be what stops the user booking again. With dibs on, a
/// free timeslot past the limit is offered as a dibs instead of a booking. That
/// is safe even when the count is wrong: the server first tries to book it, and
/// only lines the user up when Aptus says no.
enum BookingRules {
    /// The rules SSSB publishes for every resident, from
    /// <https://www.sssb.se/en/book-a-laundry-room/>, shortened but not
    /// reinterpreted. The numbers that differ per laundry room are not here —
    /// they are in `LaundryRooms`.
    ///
    /// What the limit counts is spelled out because SSSB’s table does not: its
    /// "max future bookings" counts booked times, not machine groups, so taking
    /// several groups of one time uses one of the one or two a resident is
    /// allowed, not one each.
    static var residentRules: [String] {
        [
            String(
                localized: "Tag in with your Aptus tag when you start. You can’t tag in before the booked time.",
                comment: "Booking rule shown on the sign-in screen"
            ),
            String(
                localized: "A session you haven’t tagged into within 15 minutes is released to everyone again.",
                comment: "Booking rule shown on the sign-in screen"
            ),
            String(
                localized: "You can hold one or two sessions ahead at a time, depending on your laundry room.",
                comment: "Booking rule shown on the sign-in screen"
            ),
            String(
                localized: "Multiple groups of one time still count as a single session.",
                comment: "Booking rule shown on the sign-in screen"
            ),
            String(
                localized: "Cancel a session you won’t use, so someone else can take it.",
                comment: "Booking rule shown on the sign-in screen"
            )
        ]
    }
}

extension BookingRules {
    /// Whether one more session is more than the user may hold. Aptus shows
    /// this nowhere — every free timeslot keeps its book button — so it is
    /// either the room's published maximum, or a refusal that still stands
    /// because every session held at the time is still ahead.
    static func isAtSessionLimit(ahead: Set<Date>, maximum: Int?, refusedWith: Set<Date>?) -> Bool {
        if let maximum, ahead.count >= maximum { return true }
        guard let refusedWith else { return false }
        return refusedWith.isSubset(of: ahead)
    }
}

/// Why one group of one timeslot can’t be booked or released right now. `nil`
/// from `restriction(in:)` means the user may still toggle it.
enum GroupRestriction: Equatable {
    /// The timeslot has started: a session that is already running cannot be
    /// handed back, and a free one is no longer offered once Aptus drops its
    /// book button.
    case started
    /// Someone else holds it.
    case taken
    /// Free, but Aptus offers no way to book it — most often the laundry room's
    /// session limit, already used up.
    case notBookable
    /// Yours, but Aptus offers no way to release it.
    case notCancellable

    /// The one word or two shown beside the group's name. Short on purpose: it
    /// is the whole explanation the user gets, and the row it sits on is
    /// already disabled and dimmed. A group with no restriction says nothing at
    /// all, so there is no label for the ordinary case.
    func label(for status: GroupStatus) -> String {
        switch (status, self) {
        case (.own, .started):
            return String(localized: "In progress", comment: "Status beside a group whose booked session has started")
        case (.own, _):
            return String(localized: "Can’t be cancelled", comment: "Status beside a booking Aptus won’t release")
        case (_, .started):
            return String(localized: "Too late", comment: "Status beside a free group whose timeslot has already started")
        case (_, .taken):
            return String(localized: "Unavailable", comment: "Status beside a group somebody else holds")
        case (_, _):
            return String(localized: "Can’t be booked", comment: "Status beside a free group Aptus offers no book button for")
        }
    }
}

extension TimeslotGroup {
    /// What stops this group being booked or released, or `nil` when nothing
    /// does. Everything here is something upstream is certain to refuse; the
    /// per-room session quota is deliberately not part of it.
    func restriction(in timeslot: Timeslot, asOf now: Date = Date()) -> GroupRestriction? {
        let started = timeslot.hasStarted(asOf: now)
        switch status {
        case .unavailable:
            // Named as such even after the slot has started: "taken" is the
            // more useful half of a truth where both halves hold.
            return .taken
        case .bookable:
            // Aptus keeps the book button on a free session that is under
            // way, and books it. Without the button, "too late" is the truer
            // reason once the slot has started.
            if canBook { return nil }
            return started ? .started : .notBookable
        case .own:
            if started { return .started }
            return canCancel ? nil : .notCancellable
        }
    }
}

extension TimeslotGroup {
    /// Not the user's to book yet, and not started, so the server can still
    /// book it for them. Either somebody else holds it and it may free up —
    /// cancelled, or released 15 minutes in when nobody tags in — or it is
    /// free but past the user's session limit, and is booked once one of their
    /// sessions starts or is cancelled. Aptus has no waiting list; the server
    /// keeps one.
    func canCallDibs(in timeslot: Timeslot, asOf now: Date = Date()) -> Bool {
        guard !timeslot.hasStarted(asOf: now) else { return false }
        return status == .unavailable || isFreePastLimit
    }

    /// Free for everyone else, but past the user's session limit. Being in line
    /// for a free group says so by itself: the server books it otherwise.
    var isFreePastLimit: Bool {
        status == .bookable && (pastLimit || hasDibs || !canBook)
    }
}

extension Timeslot {
    var startDate: Date? { LaundryStore.parseISO8601(startAt) }

    /// The timeslot as someone at their session limit sees it. One already
    /// under way is no future session, and another group of a timeslot the user
    /// holds is the same session, so the limit reaches neither.
    func markedPastLimit(asOf now: Date = Date()) -> Timeslot {
        guard !hasStarted(asOf: now), !groups.contains(where: { $0.status == .own }) else { return self }
        var marked = self
        for index in marked.groups.indices where marked.groups[index].status == .bookable {
            marked.groups[index].pastLimit = true
        }
        return marked
    }

    /// Visible groups the user could join the line for and is not in yet.
    func dibsableGroups(hidden: Set<Int>, asOf now: Date = Date()) -> [TimeslotGroup] {
        groups.filter { !hidden.contains($0.groupId) && !$0.hasDibs && $0.canCallDibs(in: self, asOf: now) }
    }

    /// Visible free groups the user could line up for because their session
    /// limit is what stops them booking — the ones worth showing in the week
    /// list, unlike somebody else's booking.
    func freePastLimitGroups(hidden: Set<Int>, asOf now: Date = Date()) -> [TimeslotGroup] {
        dibsableGroups(hidden: hidden, asOf: now).filter(\.isFreePastLimit)
    }

    /// Whether the user is in line for any visible group of this timeslot.
    func hasDibs(hidden: Set<Int>) -> Bool {
        groups.contains { !hidden.contains($0.groupId) && $0.hasDibs }
    }

    /// A date the app failed to parse counts as still ahead: an unreadable
    /// timestamp must never be what silently blocks a booking.
    func hasStarted(asOf now: Date = Date()) -> Bool {
        guard let startDate else { return false }
        return startDate <= now
    }

    /// The groups the user could still act on, hidden ones left out.
    func actionableGroups(hidden: Set<Int>, asOf now: Date = Date()) -> [TimeslotGroup] {
        groups.filter { !hidden.contains($0.groupId) && $0.restriction(in: self, asOf: now) == nil }
    }

    /// Whether any visible group of this timeslot is booked by the user. A
    /// booking is never filtered out of the week list, however late it is.
    func hasOwnGroup(hidden: Set<Int>) -> Bool {
        groups.contains { !hidden.contains($0.groupId) && $0.status == .own }
    }
}
