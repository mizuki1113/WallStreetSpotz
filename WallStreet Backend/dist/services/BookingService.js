"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.BookingService = void 0;
const ormconfig_1 = require("../ormconfig");
const Booking_1 = require("../entities/Booking");
const TimeSlot_1 = require("../entities/TimeSlot");
const typeorm_1 = require("typeorm"); // <-- ADDED Brackets here
const PENDING_LOCK_MINUTES = 10; // Lock duration (used for calculation)
class BookingService {
    constructor() {
        this.bookingRepo = ormconfig_1.AppDataSource.getRepository(Booking_1.Booking);
        this.timeSlotRepo = ormconfig_1.AppDataSource.getRepository(TimeSlot_1.TimeSlot);
    }
    generateBookingReference() {
        return `WS-${Math.random().toString(36).substr(2, 9).toUpperCase()}`;
    }
    // FIX 1.A: Updated to exclude PENDING bookings that are not expired (Ghost Availability Fix)
    async getAvailableSlots(date) {
        const allSlots = await this.timeSlotRepo.find({ where: { isActive: true } });
        const bookedSlots = await this.bookingRepo
            .createQueryBuilder('booking')
            .where('booking.bookingDate = :date', { date })
            // Now checking for CONFIRMED status OR PENDING status with an unexpired lock
            .andWhere(new typeorm_1.Brackets(qb => {
            qb.where("booking.status = 'CONFIRMED'")
                .orWhere("booking.status = 'PENDING' AND booking.lockedUntil > NOW()");
        }))
            .getMany();
        const bookedTimeSlots = new Set();
        bookedSlots.forEach((b) => {
            // NOTE: Assuming b.timeSlots is an array of time strings (e.g., ['10:00-11:00'])
            if (Array.isArray(b.timeSlots)) {
                b.timeSlots.forEach((t) => bookedTimeSlots.add(t));
            }
        });
        return allSlots.map(slot => ({
            time: slot.timeRange,
            displayTime: slot.displayTime,
            rate: Number(slot.rate),
            available: !bookedTimeSlots.has(slot.timeRange),
            period: slot.period,
        }));
    }
    // Removed old `createBooking` function. The `reserveSlots` pattern is correct for locking.
    /**
     * Internal reservation logic wrapped in a transaction.
     * NOTE: This manual check is a business logic guard. The database's Partial Index (23505) is the true, atomic guard.
     */
    static async __reserveSlotsInternal(bookingRepo, manager, date, requestedTimes, customerInfo = {}) {
        // 1. Fetch active bookings (PENDING, CONFIRMED)
        const existing = await manager
            .createQueryBuilder(Booking_1.Booking, 'b')
            .where('b.bookingDate = :date', { date })
            .andWhere('b.status IN (:...st)', { st: ['PENDING', 'CONFIRMED'] })
            .getMany();
        // 2. Check for conflict and lock expiry:
        const now = new Date();
        for (const b of existing) {
            if (!Array.isArray(b.timeSlots))
                continue;
            const overlap = requestedTimes.some(t => b.timeSlots.includes(t));
            if (!overlap)
                continue;
            // 2a. If confirmed => conflict
            if (b.status === 'CONFIRMED') {
                const e = new Error('slot_taken');
                e.code = 'slot_taken';
                e.message = 'One or more requested slots are already confirmed by another user';
                throw e;
            }
            // 2b. If pending, check expiry
            if (b.status === 'PENDING') {
                const lockedUntil = b.lockedUntil ?? null;
                if (lockedUntil && new Date(lockedUntil) > now) {
                    // pending and not expired -> conflict
                    const e = new Error('slot_taken');
                    e.code = 'slot_taken';
                    e.message = 'One or more requested slots are currently pending confirmation';
                    throw e;
                }
                // else pending but expired -> continue (logic will overwrite or the cleanup cron will handle it)
            }
        }
        // 3. No conflicts -> create pending booking with lockedUntil
        const lockedUntil = new Date(Date.now() + PENDING_LOCK_MINUTES * 60 * 1000);
        const totalRate = (customerInfo.slotDetails ?? []).reduce((sum, s) => sum + Number(s.rate ?? 0), 0);
        const bookingPayload = {
            bookingReference: (customerInfo.bookingReference ?? `WS-${Math.random().toString(36).substr(2, 9).toUpperCase()}`),
            customerName: customerInfo.customer_name ?? customerInfo.customerName ?? null,
            email: customerInfo.email ?? null,
            phone: customerInfo.phone ?? null,
            bookingDate: date,
            timeSlots: requestedTimes,
            slotDetails: customerInfo.slotDetails ?? null,
            totalRate: totalRate || customerInfo.totalRate || 0,
            status: 'PENDING',
            emailSent: false,
            lockedUntil: lockedUntil, // Using the camelCase property for TypeORM consistency
            createdAt: new Date(),
        };
        if (customerInfo.customerId) {
            bookingPayload['customer_id'] = customerInfo.customerId;
        }
        const bookingEntity = manager.create(Booking_1.Booking, bookingPayload);
        const saved = await manager.save(bookingEntity);
        return saved;
    }
    async reserveSlots(date, requestedTimes, customerInfo = {}) {
        if (!requestedTimes || !Array.isArray(requestedTimes) || requestedTimes.length === 0) {
            throw { status: 400, message: 'Please provide at least one time slot to reserve' };
        }
        try {
            const saved = await ormconfig_1.AppDataSource.manager.transaction(async (manager) => {
                return await BookingService.__reserveSlotsInternal(this.bookingRepo, manager, date, requestedTimes, customerInfo);
            });
            return saved;
        }
        catch (err) {
            // Map DB unique violation if it happens during insertion (very unlikely if __reserveSlotsInternal runs)
            // This is a safety catch for the initial PENDING insert.
            if (err instanceof typeorm_1.QueryFailedError && err.code === '23505') {
                const e = new Error('slot_taken');
                e.code = 'slot_taken';
                e.message = 'One or more requested slots are currently pending confirmation';
                throw e;
            }
            // Propagate business error with code 'slot_taken'
            if (err.code === 'slot_taken')
                throw err;
            // Re-throw other errors
            throw err;
        }
    }
    // FIX 2.A: Added try/catch to handle concurrency crash (BUG-003)
    async confirmBooking(bookingId) {
        const booking = await this.bookingRepo.findOne({ where: { id: bookingId } });
        if (!booking) {
            throw { status: 404, message: 'Booking not found' };
        }
        // --- Start Critical Update ---
        try {
            // Note: We are skipping the manual conflict check here, 
            // relying on the atomic database UPDATE and the 23505 catch block below.
            booking.status = 'CONFIRMED';
            booking.lockedUntil = null; // Clear lock time
            return await this.bookingRepo.save(booking);
        }
        catch (error) {
            // CATCH: If the database throws a unique constraint error (code 23505), 
            // it means another user confirmed this slot fractions of a second earlier.
            if (error instanceof typeorm_1.QueryFailedError && error.code === '23505') {
                // This is the race condition (BUG-003) handled gracefully
                throw {
                    status: 409,
                    message: 'This slot has just been confirmed by another user. Please select a different time.',
                };
            }
            // Re-throw any other errors
            throw error;
        }
        // --- End Critical Update ---
    }
    // FIX 1.B: New function to explicitly release the lock when user backs out (Bug Report 2 Fix)
    /**
     * Releases a pending lock by deleting the pending booking record.
     * Used when a user navigates away or cancels during the payment process.
     * @param bookingId The ID of the pending booking to delete.
     */
    async releasePendingLock(bookingId) {
        // Only deletes if the status is PENDING.
        const result = await this.bookingRepo.delete({
            id: bookingId,
            status: 'PENDING',
        });
        if (result.affected === 0) {
            // Log this: it was already confirmed, cancelled, or the ID was wrong.
            return { success: false, message: 'No active pending lock was found or released.' };
        }
        // Frontend must call this function via a new API endpoint on the "Back" action.
        return { success: true, message: 'Lock released.' };
    }
    // --- Remaining functions untouched ---
    async getAllBookings() {
        return await this.bookingRepo.find({
            order: { createdAt: 'DESC' },
            relations: ['transactions'],
        });
    }
    async getBookingById(id) {
        const booking = await this.bookingRepo.findOne({
            where: { id },
            relations: ['transactions'],
        });
        if (!booking) {
            throw { status: 404, message: 'Booking not found' };
        }
        return booking;
    }
    async updateBookingStatus(id, status) {
        const booking = await this.getBookingById(id);
        booking.status = status;
        return await this.bookingRepo.save(booking);
    }
    async deleteBooking(id) {
        const result = await this.bookingRepo.delete(id);
        if (result.affected === 0) {
            throw { status: 404, message: 'Booking not found' };
        }
        return { success: true };
    }
    async getBookingStats() {
        const allBookings = await this.bookingRepo.find();
        const today = new Date().toISOString().split('T')[0];
        const todayBookings = allBookings.filter(b => String(b.bookingDate).split('T')[0] === today);
        const confirmedBookings = allBookings.filter(b => b.status === 'CONFIRMED');
        const totalRevenue = confirmedBookings.reduce((sum, b) => sum + Number(b.totalRate ?? 0), 0);
        const pendingCount = allBookings.filter(b => b.status === 'PENDING').length;
        return {
            totalBookings: allBookings.length,
            todayBookings: todayBookings.length,
            totalRevenue,
            pendingBookings: pendingCount,
        };
    }
}
exports.BookingService = BookingService;
