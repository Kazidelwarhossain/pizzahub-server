import express from "express";
import { ObjectId } from "mongodb";

const PREMIUM_DAYS = 31;
const daysFromNow = (d) => new Date(Date.now() + d * 24 * 60 * 60 * 1000);

export function registerStripeWebhook(app, { stripe, users, transactions }) {
  // raw body দরকার, তাই এটা express.json()-এর আগে বসে
  app.post("/webhook/stripe", express.raw({ type: "application/json" }), async (req, res) => {
    if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) {
      return res.status(503).send("Stripe is not configured");
    }

    let event;
    try {
      event = stripe.webhooks.constructEvent(
        req.body,
        req.headers["stripe-signature"],
        process.env.STRIPE_WEBHOOK_SECRET
      );
    } catch (err) {
      console.error("Webhook signature verification failed:", err.message);
      return res.status(400).send("Webhook signature verification failed");
    }

    try {
      switch (event.type) {
        // প্রথম পেমেন্ট সফল
        case "checkout.session.completed": {
          const s = event.data.object;
          if (s.mode !== "subscription" || s.payment_status !== "paid") break;

          const vendorId = s.metadata?.vendorId;
          if (!ObjectId.isValid(vendorId)) break;

          await transactions.updateOne(
            { stripeSessionId: s.id },
            {
              $setOnInsert: {
                vendorId: new ObjectId(vendorId),
                plan: "premium",
                amount: s.amount_total,
                currency: s.currency,
                stripeSessionId: s.id,
                stripeSubscriptionId: s.subscription || null,
                status: "paid",
                createdAt: new Date(),
              },
            },
            { upsert: true }
          );

          await users.updateOne(
            { _id: new ObjectId(vendorId) },
            {
              $set: {
                subscriptionPlan: "premium",
                subscriptionExpiresAt: daysFromNow(PREMIUM_DAYS),
                stripeSubscriptionId: s.subscription || null,
              },
            }
          );
          break;
        }

        // মাসিক নবায়ন
        case "invoice.paid": {
          const inv = event.data.object;
          if (inv.billing_reason !== "subscription_cycle") break;

          const subId = inv.subscription || inv.parent?.subscription_details?.subscription;
          if (!subId) break;

          const vendor = await users.findOne({ stripeSubscriptionId: subId });
          if (!vendor) break;

          await transactions.updateOne(
            { stripeInvoiceId: inv.id },
            {
              $setOnInsert: {
                vendorId: vendor._id,
                plan: "premium",
                amount: inv.amount_paid,
                currency: inv.currency,
                stripeSessionId: null,
                stripeInvoiceId: inv.id,
                stripeSubscriptionId: subId,
                status: "paid",
                createdAt: new Date(),
              },
            },
            { upsert: true }
          );
          await users.updateOne(
            { _id: vendor._id },
            { $set: { subscriptionPlan: "premium", subscriptionExpiresAt: daysFromNow(PREMIUM_DAYS) } }
          );
          break;
        }

        // বাতিল বা মেয়াদ শেষ
        case "customer.subscription.deleted": {
          const sub = event.data.object;
          await users.updateOne(
            { stripeSubscriptionId: sub.id },
            {
              $set: { subscriptionPlan: "free" },
              $unset: { subscriptionExpiresAt: "", stripeSubscriptionId: "" },
            }
          );
          break;
        }

        default:
          break;
      }
      res.send({ received: true });
    } catch (err) {
      console.error("Webhook handling failed:", err);
      res.status(500).send("Webhook handler failed");
    }
  });
}