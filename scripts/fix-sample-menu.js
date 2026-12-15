import "dotenv/config";
import dns from "node:dns";
import { MongoClient } from "mongodb";

dns.setServers(["8.8.8.8", "1.1.1.1"]);

const px = (id) =>
  `https://images.pexels.com/photos/${id}/pexels-photo-${id}.jpeg?auto=compress&cs=tinysrgb&w=800&h=600&dpr=1`;

// প্রতিটি আইটেমের জন্য দুটো করে পিজ্জার ছবি (Pexels, বিনামূল্যে ব্যবহারযোগ্য)
const IMAGES = {
  "Margherita Classic": [6223227, 6223196],
  "Pepperoni Feast": [6223198, 4109073],
  "Garden Veggie Delight": [5903266, 6223193],
  "BBQ Chicken Supreme": [12032522, 6223226],
  "Beef Sausage Overload": [5903233, 4773767],
  "Four Cheese Gourmet": [5908255, 6223233],
};
const REMOVE = ["Garlic Bread Sticks", "Chocolate Lava Cake"];

const client = new MongoClient(process.env.MONGODB_URI);
await client.connect();
const db = client.db("pizzahubDB");
const col = db.collection("menuitems");
const orders = db.collection("orders");

// শুধু picsum-এর এলোমেলো ছবিওয়ালা নমুনা আইটেম নিয়ে কাজ করবে
const items = await col.find({ "images.0": { $regex: "picsum\\.photos" } }).toArray();
console.log(`Found ${items.length} sample items`);

const groups = new Map();
for (const it of items) {
  if (!groups.has(it.itemName)) groups.set(it.itemName, []);
  groups.get(it.itemName).push(it._id);
}

for (const [name, ids] of groups) {
  // কোন কপিতে অর্ডার আছে (সেগুলো মোছা যাবে না)
  const ordered = (await orders.distinct("itemId", { itemId: { $in: ids } })).map(String);

  if (REMOVE.includes(name)) {
    const del = ids.filter((id) => !ordered.includes(String(id)));
    if (del.length) await col.deleteMany({ _id: { $in: del } });
    console.log(`Removed ${del.length} x ${name}`);
    continue;
  }

  const keep = new Set(ordered);
  if (keep.size === 0) keep.add(String(ids[0]));

  const del = ids.filter((id) => !keep.has(String(id)));
  if (del.length) await col.deleteMany({ _id: { $in: del } });

  const imgs = IMAGES[name];
  if (imgs) {
    const keepIds = ids.filter((id) => keep.has(String(id)));
    await col.updateMany({ _id: { $in: keepIds } }, { $set: { images: imgs.map(px) } });
    console.log(`Updated ${name} (removed ${del.length} duplicate)`);
  } else {
    console.log(`No image mapping for ${name}`);
  }
}

await client.close();