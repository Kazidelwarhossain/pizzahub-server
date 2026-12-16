# PizzaHub Server

Express.js + MongoDB REST API for **PizzaHub**, a role-based pizza ordering platform (customer, vendor, admin).

- **Live API:** <https://pizzahub-server-gilt.vercel.app>
- **Live site:** <https://pizzahub-client-teal.vercel.app>
- **Client repo:** https://github.com/Kazidelwarhossain/pizzahub-client

## Tech Stack
express, cors, dotenv, mongodb, jose (JWT verification), stripe

## Environment Variables
`MONGODB_URI`, `AUTH_URL` (client URL, used to fetch the JWKS), `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `PORT` (optional)

## Installation & Run Locally
```bash
git clone <server-repo-url>
cd pizzahub-server
npm install
cp .env.example .env     # then fill in the values
npm run dev              # http://localhost:8000
```

## Security Model
- `verifyToken` verifies the Better Auth JWT (signature via JWKS), loads the user from MongoDB and rejects blocked users (403). Missing, invalid or expired tokens return 401.
- `requireRole("admin" | "vendor" | "customer")` enforces the role on the server (403). The role is never taken from the client.
- Resource ownership is checked before every update or delete.
- The Stripe webhook verifies the signature; Premium is activated only after a verified event.

## API Overview
| Method | Endpoint | Access |
|---|---|---|
| GET | `/menu`, `/menu/featured`, `/menu/:id` | Public |
| POST/PUT/PATCH/DELETE | `/vendor/menu...` | Vendor |
| GET/PATCH | `/vendor/orders...`, `/vendor/stats` | Vendor |
| GET/POST | `/vendor/subscription`, `/vendor/subscription/checkout`, `/vendor/subscription/cancel` | Vendor |
| POST | `/orders` | Customer |
| GET/PATCH | `/customer/orders...`, `/customer/stats` | Customer |
| GET/PATCH/DELETE | `/admin/stats`, `/admin/users...`, `/admin/menu...`, `/admin/transactions` | Admin |
| POST | `/webhook/stripe` | Stripe (signed) |

## Challenge: Advanced Search and Sorting
`GET /menu?search=&category=&location=&sort=&page=&limit=` builds an aggregation pipeline: `$match` (approved items, escaped case-insensitive regex, category) → `$sort` (`price_asc`, `price_desc`, newest) → `$skip` / `$limit` → `$lookup` (vendor info).