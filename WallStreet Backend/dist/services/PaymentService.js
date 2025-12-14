"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.PaymentService = void 0;
const ormconfig_1 = require("../ormconfig");
const Transaction_1 = require("../entities/Transaction");
const BookingService_1 = require("./BookingService");
class PaymentService {
    constructor() {
        this.txRepo = ormconfig_1.AppDataSource.getRepository(Transaction_1.Transaction);
        this.bookingService = new BookingService_1.BookingService();
    }
    // ✅ Called by payment.controller initiatePayment
    async initiatePayment(data) {
        const { amount, booking } = data;
        // Create booking with multiple slots
        const createdBooking = await this.bookingService.reserveSlots(booking.date, booking.timeSlots.map(ts => ts.time), {
            customerName: booking.name,
            email: booking.email,
            phone: booking.contact,
            slotDetails: booking.timeSlots,
        });
        // Create QR-based transaction
        const qr = await this.initiateQRCodePayment(createdBooking.id, amount);
        return {
            bookingId: createdBooking.id,
            bookingReference: createdBooking.bookingReference,
            transactionId: qr.transactionId,
            providerReference: qr.providerReference,
            amount,
        };
    }
    // Existing QR flow
    async initiateQRCodePayment(bookingId, amount) {
        const providerRef = `gcash_${Date.now()}_${Math.random()
            .toString(36)
            .substr(2, 9)}`;
        const tx = this.txRepo.create({
            booking: { id: bookingId },
            providerReference: providerRef,
            status: 'initiated',
            amount,
            paymentMethod: 'gcash',
        });
        await this.txRepo.save(tx);
        return {
            transactionId: tx.id,
            providerReference: providerRef,
            requiresProof: true,
        };
    }
    async handleGcashWebhook(payload) {
        const providerRef = payload.reference;
        const tx = await this.txRepo.findOne({
            where: { providerReference: providerRef },
            relations: ['booking'],
        });
        if (!tx)
            throw { status: 404, message: 'Transaction not found' };
        if (payload.status === 'success' || payload.status === 'COMPLETED') {
            tx.status = 'success';
            await this.txRepo.save(tx);
            if (tx.booking?.id) {
                await this.bookingService.confirmBooking(tx.booking.id);
            }
        }
        else {
            tx.status = 'failed';
            await this.txRepo.save(tx);
        }
        return tx;
    }
    async getTransactionById(id) {
        const tx = await this.txRepo.findOne({
            where: { id },
            relations: ['booking'],
        });
        if (!tx) {
            throw { status: 404, message: 'Transaction not found' };
        }
        return tx;
    }
}
exports.PaymentService = PaymentService;
