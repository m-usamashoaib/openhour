// Shapes shared by the server and the browser. Instants are epoch milliseconds.

export type BookingStatus = "pending" | "confirmed" | "cancelled" | "expired";
export type PaymentStatus = "none" | "awaiting" | "paid" | "refund_due" | "refunded" | "kept";

export type Business = {
  id: string;
  slug: string;
  name: string;
  timeZone: string;
  currency: string;
  slotStepMin: number;
  minNoticeMin: number;
  horizonDays: number;
  cancelNoticeHours: number;
  feedVersion: number;
  expiresAt: number | null;
};

export type Service = {
  id: string;
  name: string;
  description: string;
  durationMin: number;
  bufferMin: number;
  priceCents: number;
  depositCents: number;
  active: boolean;
};

export type Staff = { id: string; name: string; color: string; active: boolean; serviceIds: string[] };

export type Booking = {
  id: string;
  staffId: string;
  serviceId: string;
  staffName: string;
  serviceName: string;
  status: BookingStatus;
  startsAt: number;
  endsAt: number;
  blockedUntil: number;
  holdExpiresAt: number | null;
  customerName: string;
  customerEmail: string;
  customerTimeZone: string;
  notes: string;
  priceCents: number;
  depositCents: number;
  /** How many hours before the start the customer may still move or cancel, as agreed when booking. */
  noticeHours: number;
  paymentStatus: PaymentStatus;
  stripeSessionId: string | null;
  stripePaymentId: string | null;
  cancelledBy: "customer" | "business" | null;
  revision: number;
  createdAt: number;
};

export type Hours = { staffId: string; weekday: number; startMin: number; endMin: number };
export type TimeOff = { id: string; staffId: string; startsAt: number; endsAt: number; reason: string };
export type Message = { id: string; bookingId: string; kind: string; to: string; subject: string; body: string; sendAt: number; sentAt: number | null };

export const money = (cents: number, currency: string) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: currency.toUpperCase(), minimumFractionDigits: cents % 100 ? 2 : 0 }).format(cents / 100);

export const formatWhen = (t: number, timeZone: string) =>
  new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "long",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(t);
