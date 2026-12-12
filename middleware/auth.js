import { createRemoteJWKSet, jwtVerify } from "jose";

export const createAuthMiddleware = (db) => {
  const users = db.collection("user");
  const JWKS = createRemoteJWKSet(new URL(`${process.env.AUTH_URL}/api/auth/jwks`));

  // ১. টোকেন যাচাই, তারপর ডেটাবেস থেকে ইউজারের role ও block অবস্থা দেখা
  const verifyToken = async (req, res, next) => {
    const token = req.headers.authorization?.split(" ")[1];
    if (!token) return res.status(401).send({ message: "Unauthorized" });

    try {
      const { payload } = await jwtVerify(token, JWKS);
      const user = await users.findOne({ email: payload.email });

      if (!user) return res.status(401).send({ message: "Unauthorized" });
      if (user.isBlocked) {
        return res.status(403).send({ message: "Your account is blocked" });
      }

            const isPremium =
        user.subscriptionPlan === "premium" &&
        (!user.subscriptionExpiresAt || new Date(user.subscriptionExpiresAt) > new Date());

      req.user = {
        id: user._id.toString(),
        email: user.email,
        name: user.name,
        role: user.role || "customer",
        plan: isPremium ? "premium" : "free",
      };
      next();
    } catch {
      res.status(401).send({ message: "Invalid or expired token" });
    }
  };

  // ২. role মিলছে কি না যাচাই (verifyToken-এর পরে ব্যবহার হবে)
  const requireRole = (...roles) => (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).send({ message: "Forbidden" });
    }
    next();
  };

  return { verifyToken, requireRole };
};