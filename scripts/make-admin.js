import "dotenv/config";
import dns from "node:dns";
import { MongoClient } from "mongodb";

dns.setServers(["8.8.8.8", "1.1.1.1"]);

const email = process.argv[2];
if (!email) {
  console.log("Usage: node scripts/make-admin.js <email>");
  process.exit(1);
}

const client = new MongoClient(process.env.MONGODB_URI);
await client.connect();
const result = await client
  .db("pizzahubDB")
  .collection("user")
  .updateOne({ email }, { $set: { role: "admin" } });
console.log(result.matchedCount ? `${email} is now admin` : "User not found");
await client.close();