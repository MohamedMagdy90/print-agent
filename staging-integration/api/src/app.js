require("dotenv").config({});

const express = require("express");
const morgan = require("morgan");
const { rateLimit } = require("express-rate-limit");
const cors = require("cors");
// const path = require("path")
// const rfs = require("rotating-file-stream");
const cookieParser = require("cookie-parser");
const userAgent = require("express-useragent");
const { CONFIG } = require("./config");
const fileUpload = require("express-fileupload");
const path = require("path");

// routes import
const authRoutes = require("./routes/auth.routes");
const settingsRoutes = require("./routes/settings.routes");
const customerRoutes = require("./routes/customer.routes");
const reservationRoutes = require("./routes/reservation.routes");
const userRoutes = require("./routes/user.routes");
const menuItemRoutes = require("./routes/menu_item.routes");
const posRoutes = require("./routes/pos.routes");
const kitchenRoutes = require("./routes/kitchen.routes");
const ordersRoutes = require("./routes/orders.routes");
const invoiceRoutes = require("./routes/invoice.routes");
const dashboardRoutes = require("./routes/dashboard.routes");
const reportsRoutes = require("./routes/reports.routes");
const qrMenuRoutes = require("./routes/qrmenu.routes");
const superAdminRoutes = require("./routes/superadmin.routes");
const tableManagementRoutes = require("./routes/tableManagement.routes");
const rafeeqRoutes = require("./routes/rafeeq.routes");
const zatcaRoutes = require('./pos-zatca/routes/zatca.routes');
const jofotaraRoutes = require('./pos-jofotara/routes/jofotara.routes');
const stockSyncRoutes = require('./routes/stock_sync.routes');

// routes import

const app = express();

/**
 * Middlewares
 * */
// create write stream for logs
// const accessLogStream = rfs.createStream("access.log", {
//   interval: '1d',
//   path: path.join(__dirname, '../log')
// })

const limiter = rateLimit({
  max: 1000,
  windowMs: 60000,
  legacyHeaders: false,
  standardHeaders: true,
  message: "You exceeded limits! hold on",
});

var corsWhitelist = [CONFIG.FRONTEND_DOMAIN, "http://localhost:5173"];

var corsOptions = {
  credentials: true,
  origin: function (origin, callback) {
    // callback(null, true);
    if (corsWhitelist.indexOf(origin) !== -1 || !origin) {
      callback(null, true);
    } else {
      callback(new Error("Not allowed by CORS"));
    }
  },
};

app.use(cors(corsOptions));
app.use(cookieParser());
app.use(userAgent.express());
app.use(
  "/api/v1/auth/stripe-webhook",
  express.raw({ type: "application/json" })
);
app.use((req, res, next) => {
  if (process.env.DIRECT_PRINT_ENABLED === "true" && ["/api/v1/print-agent/jobs", "/api/v1/print-agent/inventory"].includes(req.path)) return next();
  return express.json()(req, res, next);
});
app.use(express.urlencoded({ extended: true }));
// app.use(morgan("combined", {stream: accessLogStream}));
app.use(
  fileUpload({
    preserveExtension: true,
    safeFileNames: true,
    useTempFiles: true,
    tempFileDir: path.join(__dirname, "../tmp"),
  })
);
app.use("/public", express.static(path.join(__dirname, "../public")));
app.use(morgan("tiny"));
// app.use(limiter);
/**
 * Middlewares
 * */

// routes

app.use("/api/v1/auth", authRoutes);
app.use("/api/v1/settings", settingsRoutes);
app.use("/api/v1/customers", customerRoutes);
app.use("/api/v1/customers/wallet-download", require("./routes/loyalty_wallet.routes"));
app.use("/api/v1/reservations", reservationRoutes);
app.use("/api/v1/users", userRoutes);
app.use("/api/v1/menu-items", menuItemRoutes);
app.use("/api/v1/pos", posRoutes);
app.use("/api/v1/kitchen", kitchenRoutes);
app.use("/api/v1/orders", ordersRoutes);
app.use("/api/v1/invoices", invoiceRoutes);
app.use("/api/v1/dashboard", dashboardRoutes);
app.use("/api/v1/reports", reportsRoutes);
app.use("/api/v1/reports-studio", require("./routes/reportsStudio.routes"));
const loyaltyRoutes = require("./routes/loyalty.routes");

app.use("/api/v1/qrmenu", qrMenuRoutes);
app.use("/api/v1/superadmin", superAdminRoutes);
app.use("/api/v1/table-management", tableManagementRoutes)
app.use("/api/v1/rafeeq", rafeeqRoutes)
app.use('/api/v1/zatca', zatcaRoutes);
app.use('/api/v1/jofotara', jofotaraRoutes);
app.use("/api/v1/loyalty", loyaltyRoutes);
app.use("/api/v1/stock-sync", stockSyncRoutes);

// ERP-in-POS modules: every src/modules/<name>/routes.js is mounted at
// /api/v1/<name>, so new modules never need to edit this file.
{
  const fs = require("fs");
  const modulesDir = path.join(__dirname, "modules");
  if (fs.existsSync(modulesDir)) {
    for (const name of fs.readdirSync(modulesDir).sort()) {
      const file = path.join(modulesDir, name, "routes.js");
      if (/^[a-z][a-z0-9-]*$/.test(name) && fs.existsSync(file)) {
        app.use(`/api/v1/${name}`, require(file));
      }
    }
  }
}

// routes

app.get("/", (req, res) => {
  res.send("⚡");
});

module.exports = app;
