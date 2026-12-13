import "dotenv/config";
import express from "express";
import cors from "cors";
import { ObjectId } from "mongodb";
import { connectToMongoDB } from "./db.js";
import { createAuthMiddleware } from "./middleware/auth.js";
import Stripe from "stripe";
import { registerStripeWebhook } from "./routes/stripeWebhook.js";

const app = express();
const port = process.env.PORT || 8000;

app.use(cors());


const db = await connectToMongoDB();
const { verifyToken, requireRole } = createAuthMiddleware(db);

const menuItems = db.collection("menuitems");
const orders = db.collection("orders");
const users = db.collection("user");
const transactions = db.collection("transactions");
const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
registerStripeWebhook(app, { stripe, users, transactions });
app.use(express.json());

const vendorOnly = [verifyToken, requireRole("vendor")];
const customerOnly = [verifyToken, requireRole("customer")];
const adminOnly = [verifyToken, requireRole("admin")];

const CATEGORIES = [
  "Classic Pizzas",
  "Vegetarian Pizzas",
  "Meat Lovers",
  "Specialty / Gourmet Pizzas",
  "Sides & Appetizers",
  "Beverages & Desserts",
];
const ACTIVE = ["pending", "approved"];
const FREE_LIMIT = 3;

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const todayStr = () => new Date().toISOString().split("T")[0];

const validateItem = (b) => {
  const errors = [];
  if (!b.itemName || b.itemName.trim().length < 3) errors.push("Item name must be at least 3 characters");
  if (!CATEGORIES.includes(b.category)) errors.push("Please choose a valid category");
  if (!b.description || b.description.trim().length < 20) errors.push("Description must be at least 20 characters");
  const price = Number(b.price);
  if (!Number.isFinite(price) || price <= 0) errors.push("Price must be a positive number");
  if (!b.location || !b.location.trim()) errors.push("Location is required");
  if (
    !Array.isArray(b.images) ||
    b.images.length === 0 ||
    !b.images.every((u) => typeof u === "string" && /^https?:\/\//.test(u))
  ) {
    errors.push("At least one valid image is required");
  }
  return errors;
};

// ভেন্ডরের নিরাপদ তথ্য জুড়ে দেওয়া (ইমেইল ইত্যাদি ফাঁস হয় না)
const vendorLookup = [
  { $lookup: { from: "user", localField: "vendorId", foreignField: "_id", as: "vendor" } },
  { $unwind: { path: "$vendor", preserveNullAndEmptyArrays: true } },
  {
    $addFields: {
      vendor: {
        name: "$vendor.name",
        businessName: "$vendor.businessName",
        image: "$vendor.image",
        isPremium: {
          $and: [
            { $eq: ["$vendor.subscriptionPlan", "premium"] },
            {
              $or: [
                { $eq: [{ $ifNull: ["$vendor.subscriptionExpiresAt", null] }, null] },
                { $gt: ["$vendor.subscriptionExpiresAt", "$$NOW"] },
              ],
            },
          ],
        },
      },
    },
  },
];

app.get("/", (req, res) => res.send("PizzaHub server is running"));

// ================= পাবলিক মেনু =================

// Browse: search, category, location, sort, pagination
app.get("/menu", async (req, res) => {
  try {
    const { search = "", category = "", location = "", sort = "newest" } = req.query;
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 12, 1), 50);

    const match = { status: "approved" };
    if (search.trim()) match.itemName = { $regex: escapeRegex(search.trim()), $options: "i" };
    if (CATEGORIES.includes(category)) match.category = category;
    if (location.trim()) match.location = { $regex: escapeRegex(location.trim()), $options: "i" };

    const sortStage =
      sort === "price_asc" ? { price: 1, _id: -1 }
      : sort === "price_desc" ? { price: -1, _id: -1 }
      : { createdAt: -1 };

    const [items, total] = await Promise.all([
      menuItems
        .aggregate([
          { $match: match },
          { $sort: sortStage },
          { $skip: (page - 1) * limit },
          { $limit: limit },
          ...vendorLookup,
        ])
        .toArray(),
      menuItems.countDocuments(match),
    ]);

    res.send({ items, total, page, pages: Math.ceil(total / limit) });
  } catch (err) {
    console.error("GET /menu failed:", err);
    res.status(500).send({ message: "Failed to load menu" });
  }
});

// Featured: Premium vendor-দের আইটেম আগে
app.get("/menu/featured", async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 8, 20);
    const items = await menuItems
      .aggregate([
        { $match: { status: "approved" } },
        ...vendorLookup,
        { $sort: { "vendor.isPremium": -1, createdAt: -1 } },
        { $limit: limit },
      ])
      .toArray();
    res.send(items);
  } catch (err) {
    console.error("GET /menu/featured failed:", err);
    res.status(500).send({ message: "Failed to load featured items" });
  }
});

// একটি আইটেমের বিস্তারিত
app.get("/menu/:id", async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(400).send({ message: "Invalid item id" });
  }
  try {
    const [item] = await menuItems
      .aggregate([
        { $match: { _id: new ObjectId(req.params.id), status: "approved" } },
        ...vendorLookup,
      ])
      .toArray();
    if (!item) return res.status(404).send({ message: "Menu item not found or unavailable" });
    res.send(item);
  } catch (err) {
    console.error("GET /menu/:id failed:", err);
    res.status(500).send({ message: "Failed to load item" });
  }
});

// ================= Vendor =================

const getOwnedItem = async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    res.status(400).send({ message: "Invalid item id" });
    return null;
  }
  const item = await menuItems.findOne({ _id: new ObjectId(req.params.id) });
  if (!item) {
    res.status(404).send({ message: "Menu item not found" });
    return null;
  }
  if (!item.vendorId || item.vendorId.toString() !== req.user.id) {
    res.status(403).send({ message: "You can only manage your own items" });
    return null;
  }
  return item;
};

const freeLimitReached = async (req) => {
  if (req.user.plan === "premium") return false;
  const count = await menuItems.countDocuments({
    vendorId: new ObjectId(req.user.id),
    status: { $in: ACTIVE },
  });
  return count >= FREE_LIMIT;
};

// নিজের আইটেম
app.get("/vendor/menu", ...vendorOnly, async (req, res) => {
  const items = await menuItems
    .find({ vendorId: new ObjectId(req.user.id) })
    .sort({ createdAt: -1 })
    .toArray();
  res.send(items);
});

// নতুন আইটেম (default status: pending)
app.post("/vendor/menu", ...vendorOnly, async (req, res) => {
  const errors = validateItem(req.body);
  if (errors.length) return res.status(400).send({ message: errors[0], errors });

  if (await freeLimitReached(req)) {
    return res.status(403).send({
      message: "Free plan allows only 3 active items. Upgrade to Premium to add more.",
    });
  }

  const b = req.body;
  const result = await menuItems.insertOne({
    vendorId: new ObjectId(req.user.id),
    itemName: b.itemName.trim(),
    category: b.category,
    description: b.description.trim(),
    price: Number(b.price),
    location: b.location.trim(),
    images: b.images,
    status: "pending",
    wasApproved: false,
    createdAt: new Date(),
  });
  res.status(201).send({ insertedId: result.insertedId });
});

// আপডেট (শুধু নিজের)
app.put("/vendor/menu/:id", ...vendorOnly, async (req, res) => {
  const item = await getOwnedItem(req, res);
  if (!item) return;

  const errors = validateItem(req.body);
  if (errors.length) return res.status(400).send({ message: errors[0], errors });

  const b = req.body;
  await menuItems.updateOne(
    { _id: item._id },
    {
      $set: {
        itemName: b.itemName.trim(),
        category: b.category,
        description: b.description.trim(),
        price: Number(b.price),
        location: b.location.trim(),
        images: b.images,
      },
    }
  );
  res.send({ message: "Item updated" });
});

// available / unavailable টগল
app.patch("/vendor/menu/:id/availability", ...vendorOnly, async (req, res) => {
  const item = await getOwnedItem(req, res);
  if (!item) return;

  if (item.status === "rejected") {
    return res.status(400).send({ message: "Rejected items cannot be activated" });
  }

  let newStatus;
  if (item.status === "inactive") {
    if (await freeLimitReached(req)) {
      return res.status(403).send({ message: "Free plan allows only 3 active items." });
    }
    newStatus = item.wasApproved ? "approved" : "pending";
  } else {
    newStatus = "inactive";
  }

  await menuItems.updateOne({ _id: item._id }, { $set: { status: newStatus } });
  res.send({ status: newStatus });
});

// ডিলিট (শুধু নিজের)
app.delete("/vendor/menu/:id", ...vendorOnly, async (req, res) => {
  const item = await getOwnedItem(req, res);
  if (!item) return;
  await menuItems.deleteOne({ _id: item._id });
  res.send({ message: "Item deleted" });
});

// Vendor Overview-এর সংখ্যা
app.get("/vendor/stats", ...vendorOnly, async (req, res) => {
  const vendorId = new ObjectId(req.user.id);
  const [totalItems, activeItems, pendingOrders, acceptedOrders] = await Promise.all([
    menuItems.countDocuments({ vendorId }),
    menuItems.countDocuments({ vendorId, status: { $in: ACTIVE } }),
    orders.countDocuments({ vendorId, status: "pending" }),
    orders.countDocuments({ vendorId, status: "accepted" }),
  ]);
  res.send({ totalItems, activeItems, pendingOrders, acceptedOrders, plan: req.user.plan });
});

// ================= Orders =================

// নতুন অর্ডার (শুধু customer)
app.post("/orders", ...customerOnly, async (req, res) => {
  try {
    const { itemId, deliveryDate, deliveryAddress, message = "" } = req.body;

    if (!ObjectId.isValid(itemId)) return res.status(400).send({ message: "Invalid item" });
    if (!deliveryDate || !/^\d{4}-\d{2}-\d{2}$/.test(deliveryDate)) {
      return res.status(400).send({ message: "Please choose a delivery date" });
    }
    if (deliveryDate < todayStr()) {
      return res.status(400).send({ message: "Delivery date cannot be in the past" });
    }
    if (!deliveryAddress || deliveryAddress.trim().length < 10) {
      return res.status(400).send({ message: "Please enter a complete delivery address" });
    }
    if (String(message).length > 300) {
      return res.status(400).send({ message: "Message must be under 300 characters" });
    }

    const item = await menuItems.findOne({ _id: new ObjectId(itemId) });
    if (!item || item.status !== "approved") {
      return res.status(404).send({ message: "This item is not available for ordering" });
    }
    if (!item.vendorId) {
      return res.status(500).send({ message: "This item has no vendor assigned" });
    }
    if (item.vendorId.toString() === req.user.id) {
      return res.status(403).send({ message: "You cannot order your own item" });
    }

    const duplicate = await orders.findOne({
      itemId: item._id,
      customerId: new ObjectId(req.user.id),
      deliveryDate,
      status: { $in: ["pending", "accepted"] },
    });
    if (duplicate) {
      return res.status(409).send({ message: "You already have an active order for this item on that date" });
    }

    const result = await orders.insertOne({
      itemId: item._id,
      vendorId: item.vendorId,
      customerId: new ObjectId(req.user.id),
      deliveryDate,
      deliveryAddress: deliveryAddress.trim(),
      message: String(message).trim(),
      status: "pending",
      createdAt: new Date(),
    });
    res.status(201).send({ insertedId: result.insertedId });
  } catch (err) {
    console.error("POST /orders failed:", err);
    res.status(500).send({ message: "Failed to place order" });
  }
});

// Customer: নিজের অর্ডার
app.get("/customer/orders", ...customerOnly, async (req, res) => {
  const list = await orders
    .aggregate([
      { $match: { customerId: new ObjectId(req.user.id) } },
      { $sort: { createdAt: -1 } },
      { $lookup: { from: "menuitems", localField: "itemId", foreignField: "_id", as: "item" } },
      { $unwind: { path: "$item", preserveNullAndEmptyArrays: true } },
      { $lookup: { from: "user", localField: "vendorId", foreignField: "_id", as: "vendor" } },
      { $unwind: { path: "$vendor", preserveNullAndEmptyArrays: true } },
      {
        $project: {
          deliveryDate: 1,
          deliveryAddress: 1,
          message: 1,
          status: 1,
          createdAt: 1,
          itemName: "$item.itemName",
          itemImage: { $arrayElemAt: ["$item.images", 0] },
          itemPrice: "$item.price",
          vendorName: { $ifNull: ["$vendor.businessName", "$vendor.name"] },
        },
      },
    ])
    .toArray();
  res.send(list);
});

// Customer: pending অর্ডার cancel (শুধু নিজের)
app.patch("/customer/orders/:id/cancel", ...customerOnly, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) return res.status(400).send({ message: "Invalid order id" });

  const order = await orders.findOne({ _id: new ObjectId(req.params.id) });
  if (!order) return res.status(404).send({ message: "Order not found" });
  if (order.customerId.toString() !== req.user.id) {
    return res.status(403).send({ message: "You can only cancel your own orders" });
  }
  if (order.status !== "pending") {
    return res.status(400).send({ message: "Only pending orders can be cancelled" });
  }

  const result = await orders.updateOne(
    { _id: order._id, status: "pending" },
    { $set: { status: "cancelled" } }
  );
  if (!result.modifiedCount) return res.status(409).send({ message: "Order status has changed" });
  res.send({ message: "Order cancelled" });
});

// Customer Overview-এর সংখ্যা
app.get("/customer/stats", ...customerOnly, async (req, res) => {
  const customerId = new ObjectId(req.user.id);
  const [total, pending, accepted, rejected] = await Promise.all([
    orders.countDocuments({ customerId }),
    orders.countDocuments({ customerId, status: "pending" }),
    orders.countDocuments({ customerId, status: "accepted" }),
    orders.countDocuments({ customerId, status: "rejected" }),
  ]);
  res.send({ total, pending, accepted, rejected });
});

// Vendor: নিজের কাছে আসা অর্ডার
app.get("/vendor/orders", ...vendorOnly, async (req, res) => {
  const list = await orders
    .aggregate([
      { $match: { vendorId: new ObjectId(req.user.id) } },
      { $sort: { createdAt: -1 } },
      { $lookup: { from: "menuitems", localField: "itemId", foreignField: "_id", as: "item" } },
      { $unwind: { path: "$item", preserveNullAndEmptyArrays: true } },
      { $lookup: { from: "user", localField: "customerId", foreignField: "_id", as: "customer" } },
      { $unwind: { path: "$customer", preserveNullAndEmptyArrays: true } },
      {
        $project: {
          deliveryDate: 1,
          deliveryAddress: 1,
          message: 1,
          status: 1,
          createdAt: 1,
          itemName: "$item.itemName",
          itemImage: { $arrayElemAt: ["$item.images", 0] },
          itemPrice: "$item.price",
          customerName: "$customer.name",
          customerEmail: "$customer.email",
        },
      },
    ])
    .toArray();
  res.send(list);
});

// Vendor: accept বা reject (শুধু নিজের pending অর্ডার, একবারই)
app.patch("/vendor/orders/:id/status", ...vendorOnly, async (req, res) => {
  const { status } = req.body;
  if (!["accepted", "rejected"].includes(status)) {
    return res.status(400).send({ message: "Status must be accepted or rejected" });
  }
  if (!ObjectId.isValid(req.params.id)) return res.status(400).send({ message: "Invalid order id" });

  const order = await orders.findOne({ _id: new ObjectId(req.params.id) });
  if (!order) return res.status(404).send({ message: "Order not found" });
  if (order.vendorId.toString() !== req.user.id) {
    return res.status(403).send({ message: "You cannot modify another vendor's order" });
  }
  if (order.status !== "pending") {
    return res.status(400).send({ message: "Only pending orders can be accepted or rejected, and only once" });
  }

  const result = await orders.updateOne(
    { _id: order._id, status: "pending" },
    { $set: { status, respondedAt: new Date() } }
  );
  if (!result.modifiedCount) return res.status(409).send({ message: "Order status has changed" });
  res.send({ status });
});

// ================= Admin =================

// Overview-এর সংখ্যা ও চার্টের ডেটা
app.get("/admin/stats", ...adminOnly, async (req, res) => {
  try {
    const [totalUsers, totalVendors, totalCustomers, totalMenuItems, pendingMenuItems, totalTransactions] =
      await Promise.all([
        users.countDocuments({}),
        users.countDocuments({ role: "vendor" }),
        users.countDocuments({ role: "customer" }),
        menuItems.countDocuments({}),
        menuItems.countDocuments({ status: "pending" }),
        transactions.countDocuments({}),
      ]);

    const [itemsByStatus, ordersByStatus] = await Promise.all([
      menuItems.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]).toArray(),
      orders.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]).toArray(),
    ]);

    res.send({
      totalUsers,
      totalVendors,
      totalCustomers,
      totalMenuItems,
      pendingMenuItems,
      totalTransactions,
      itemsByStatus: itemsByStatus.map((r) => ({ name: r._id, value: r.count })),
      ordersByStatus: ordersByStatus.map((r) => ({ name: r._id, value: r.count })),
    });
  } catch (err) {
    console.error("GET /admin/stats failed:", err);
    res.status(500).send({ message: "Failed to load stats" });
  }
});

// সব ইউজার (search ও role filter)
app.get("/admin/users", ...adminOnly, async (req, res) => {
  try {
    const { search = "", role = "" } = req.query;
    const query = {};
    if (["vendor", "customer", "admin"].includes(role)) query.role = role;
    if (search.trim()) {
      const rx = { $regex: escapeRegex(search.trim()), $options: "i" };
      query.$or = [{ name: rx }, { email: rx }];
    }
    const list = await users
      .find(query, {
        projection: {
          name: 1, email: 1, image: 1, role: 1, isBlocked: 1,
          businessName: 1, subscriptionPlan: 1, createdAt: 1,
        },
      })
      .sort({ createdAt: -1 })
      .toArray();
    res.send(list);
  } catch (err) {
    console.error("GET /admin/users failed:", err);
    res.status(500).send({ message: "Failed to load users" });
  }
});

// Block / Unblock
app.patch("/admin/users/:id/block", ...adminOnly, async (req, res) => {
  const { blocked } = req.body;
  if (typeof blocked !== "boolean") return res.status(400).send({ message: "blocked must be true or false" });
  if (!ObjectId.isValid(req.params.id)) return res.status(400).send({ message: "Invalid user id" });
  if (req.params.id === req.user.id) return res.status(400).send({ message: "You cannot block yourself" });

  const target = await users.findOne({ _id: new ObjectId(req.params.id) });
  if (!target) return res.status(404).send({ message: "User not found" });
  if (target.role === "admin") return res.status(403).send({ message: "Admin accounts cannot be blocked" });

  await users.updateOne({ _id: target._id }, { $set: { isBlocked: blocked } });
  res.send({ isBlocked: blocked });
});

// সব মেনু আইটেম (search, category, status)
app.get("/admin/menu", ...adminOnly, async (req, res) => {
  try {
    const { search = "", category = "", status = "" } = req.query;
    const match = {};
    if (search.trim()) match.itemName = { $regex: escapeRegex(search.trim()), $options: "i" };
    if (CATEGORIES.includes(category)) match.category = category;
    if (["pending", "approved", "rejected", "inactive"].includes(status)) match.status = status;

    const list = await menuItems
      .aggregate([
        { $match: match },
        { $sort: { createdAt: -1 } },
        { $lookup: { from: "user", localField: "vendorId", foreignField: "_id", as: "vendor" } },
        { $unwind: { path: "$vendor", preserveNullAndEmptyArrays: true } },
        { $addFields: { vendorName: { $ifNull: ["$vendor.businessName", "$vendor.name"] } } },
        { $project: { vendor: 0 } },
      ])
      .toArray();
    res.send(list);
  } catch (err) {
    console.error("GET /admin/menu failed:", err);
    res.status(500).send({ message: "Failed to load menu items" });
  }
});

// approve / reject / inactive
app.patch("/admin/menu/:id/status", ...adminOnly, async (req, res) => {
  const { status } = req.body;
  if (!["approved", "rejected", "inactive"].includes(status)) {
    return res.status(400).send({ message: "Invalid status" });
  }
  if (!ObjectId.isValid(req.params.id)) return res.status(400).send({ message: "Invalid item id" });

  const set = { status };
  if (status === "approved") set.wasApproved = true;

  const result = await menuItems.updateOne({ _id: new ObjectId(req.params.id) }, { $set: set });
  if (!result.matchedCount) return res.status(404).send({ message: "Menu item not found" });
  res.send({ status });
});

// অনুপযুক্ত আইটেম মুছে ফেলা
app.delete("/admin/menu/:id", ...adminOnly, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) return res.status(400).send({ message: "Invalid item id" });
  const result = await menuItems.deleteOne({ _id: new ObjectId(req.params.id) });
  if (!result.deletedCount) return res.status(404).send({ message: "Menu item not found" });
  res.send({ message: "Item deleted" });
});

// লেনদেন (শুধু দেখা। এডিট বা ডিলিটের কোনো রুটই নেই, ইচ্ছাকৃতভাবে)
app.get("/admin/transactions", ...adminOnly, async (req, res) => {
  try {
    const list = await transactions
      .aggregate([
        { $sort: { createdAt: -1 } },
        { $lookup: { from: "user", localField: "vendorId", foreignField: "_id", as: "vendor" } },
        { $unwind: { path: "$vendor", preserveNullAndEmptyArrays: true } },
        {
          $project: {
            plan: 1, amount: 1, currency: 1, status: 1, createdAt: 1,
            vendorName: { $ifNull: ["$vendor.businessName", "$vendor.name"] },
            vendorEmail: "$vendor.email",
          },
        },
      ])
      .toArray();
    res.send(list);
  } catch (err) {
    console.error("GET /admin/transactions failed:", err);
    res.status(500).send({ message: "Failed to load transactions" });
  }
});


// ================= Subscription =================
const PREMIUM_PRICE_CENTS = 999; // $9.99 প্রতি মাস

// বর্তমান প্ল্যান (Success পেজ এটা দেখে, ফ্রন্টএন্ডের redirect দেখে নয়)
app.get("/vendor/subscription", ...vendorOnly, async (req, res) => {
  const u = await users.findOne(
    { _id: new ObjectId(req.user.id) },
    { projection: { subscriptionExpiresAt: 1, stripeSubscriptionId: 1 } }
  );
  res.send({
    plan: req.user.plan,
    expiresAt: u?.subscriptionExpiresAt || null,
    canCancel: !!u?.stripeSubscriptionId,
  });
});

// Checkout Session তৈরি (vendorId আসে টোকেন থেকে, তাই অন্য vendor-এর নামে session বানানো যায় না)
app.post("/vendor/subscription/checkout", ...vendorOnly, async (req, res) => {
  if (!stripe) return res.status(503).send({ message: "Payments are not configured" });
  if (req.user.plan === "premium") {
    return res.status(400).send({ message: "You are already on the Premium plan" });
  }

  try {
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: "usd",
            unit_amount: PREMIUM_PRICE_CENTS,
            recurring: { interval: "month" },
            product_data: {
              name: "PizzaHub Premium",
              description: "Unlimited menu items, Premium badge and featured placement",
            },
          },
        },
      ],
      customer_email: req.user.email,
      metadata: { vendorId: req.user.id },
      subscription_data: { metadata: { vendorId: req.user.id } },
      success_url: `${process.env.AUTH_URL}/payment/success`,
      cancel_url: `${process.env.AUTH_URL}/payment/cancel`,
    });
    res.send({ url: session.url });
  } catch (err) {
    console.error("Checkout session failed:", err);
    res.status(500).send({ message: "Could not start checkout. Please try again." });
  }
});

// Subscription বাতিল (প্ল্যান বদলায় webhook-এর পর)
app.post("/vendor/subscription/cancel", ...vendorOnly, async (req, res) => {
  if (!stripe) return res.status(503).send({ message: "Payments are not configured" });

  const u = await users.findOne(
    { _id: new ObjectId(req.user.id) },
    { projection: { stripeSubscriptionId: 1 } }
  );
  if (!u?.stripeSubscriptionId) {
    return res.status(400).send({ message: "No active subscription to cancel" });
  }

  try {
    await stripe.subscriptions.cancel(u.stripeSubscriptionId);
    res.send({ message: "Subscription cancelled. Your plan will switch to Free shortly." });
  } catch (err) {
    console.error("Cancel subscription failed:", err);
    res.status(500).send({ message: "Could not cancel subscription" });
  }
});
if (process.env.NODE_ENV !== "production") 
  
  
  {
  app.listen(port, () => console.log(`Server on port ${port}`));
}

export default app;