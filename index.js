import "dotenv/config";
import express from "express";
import cors from "cors";
import { connectToMongoDB } from "./db.js";

const app = express();
const port = process.env.PORT || 8000;

app.use(cors());
app.use(express.json());

const db = await connectToMongoDB();

app.get("/", (req, res) => res.send("PizzaHub server is running"));

if (process.env.NODE_ENV !== "production") {
  app.listen(port, () => console.log(`Server on port ${port}`));
}

export default app;