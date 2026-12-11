import "dotenv/config";
import express from "express";
import cors from "cors";
import { connectToMongoDB } from "./db.js";
import { createAuthMiddleware } from "./middleware/auth.js";

const app = express();
const port = process.env.PORT || 8000;

app.use(cors());
app.use(express.json());

const db = await connectToMongoDB();
const { verifyToken, requireRole } = createAuthMiddleware(db);

app.get("/", (req, res) => res.send("PizzaHub server is running"));

// অস্থায়ী পরীক্ষার রুট (পরে মুছে দেব)
app.get("/me", verifyToken, (req, res) => res.send(req.user));
app.get("/vendor/ping", verifyToken, requireRole("vendor"), (req, res) => res.send({ ok: "vendor area" }));
app.get("/admin/ping", verifyToken, requireRole("admin"), (req, res) => res.send({ ok: "admin area" }));

if (process.env.NODE_ENV !== "production") {
  app.listen(port, () => console.log(`Server on port ${port}`));
}

export default app;