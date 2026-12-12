import "dotenv/config";
import dns from "node:dns";
import { MongoClient } from "mongodb";

dns.setServers(["8.8.8.8", "1.1.1.1"]);

const client = new MongoClient(process.env.MONGODB_URI);
await client.connect();
const db = client.db("pizzahubDB");

const vendor = await db.collection("user").findOne({ role: "vendor" });
console.log("Vendor found:", vendor ? { email: vendor.email, _id: String(vendor._id) } : null);

if (!vendor || !vendor._id) {
  console.log("No valid vendor found. Create a vendor account first.");
  await client.close();
  process.exit(1);
}

const vendorId = vendor._id;

await db.collection("menuitems").deleteMany({});

const img = (n) => [
  `https://picsum.photos/seed/pizza${n}a/800/600`,
  `https://picsum.photos/seed/pizza${n}b/800/600`,
];

const base = [
  ["Margherita Classic", "Classic Pizzas", 450, "Gazipur Sadar", "Fresh tomato sauce, mozzarella and basil on a thin crust."],
  ["Pepperoni Feast", "Meat Lovers", 650, "Tongi, Gazipur", "Loaded with spicy pepperoni and double mozzarella cheese."],
  ["Garden Veggie Delight", "Vegetarian Pizzas", 520, "Konabari, Gazipur", "Capsicum, mushroom, olives, onion and sweet corn on tomato base."],
  ["BBQ Chicken Supreme", "Specialty / Gourmet Pizzas", 780, "Uttara, Dhaka", "Smoky BBQ sauce, grilled chicken, red onion and cheddar."],
  ["Garlic Bread Sticks", "Sides & Appetizers", 180, "Gazipur Sadar", "Crispy garlic bread sticks served with cheesy dip."],
  ["Chocolate Lava Cake", "Beverages & Desserts", 220, "Tongi, Gazipur", "Warm chocolate cake with a gooey molten centre."],
  ["Beef Sausage Overload", "Meat Lovers", 720, "Mirpur, Dhaka", "Beef sausage, bacon bits and jalapeno on rich cheese."],
  ["Four Cheese Gourmet", "Specialty / Gourmet Pizzas", 820, "Uttara, Dhaka", "Mozzarella, cheddar, parmesan and cream cheese blend."],
];

const docs = base.map(([itemName, category, price, location, description], i) => ({
  vendorId,
  itemName,
  category,
  description,
  price,
  location,
  images: img(i + 1),
  status: "approved",
  wasApproved: true,
  createdAt: new Date(Date.now() - i * 3600 * 1000),
}));

const result = await db.collection("menuitems").insertMany(docs);
console.log(`Inserted ${result.insertedCount} items for vendor ${vendor.email}`);
await client.close();