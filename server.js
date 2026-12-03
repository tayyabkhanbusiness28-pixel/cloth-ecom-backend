
import express from "express";
import mongoose from "mongoose";
import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";

const backendDirectory = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(backendDirectory, ".env") });

const normalizeMongoUri = (uri) => {
  if (!uri) return uri;

  try {
    const url = new URL(uri);

    // Only default retryWrites=false for local/standalone URIs, not Atlas SRV URIs
    if (!uri.startsWith("mongodb+srv://") && url.searchParams.get("retryWrites") === null) {
      url.searchParams.set("retryWrites", "false");
    }

    return url.toString();
  } catch {
    return uri;
  }
};

const app = express();
const PORT = process.env.PORT || 3007;

app.set("trust proxy", 1);

// ==========================================
// 1. MIDDLEWARE
// ==========================================

app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" }
  })
);

const allowedOrigins = (process.env.CLIENT_URL || "http://localhost:5173")
  .split(",")
  .map((origin) => origin.trim().replace(/\/+$/, ""))
  .filter(Boolean);

const isVercelOrigin = (origin) => {
  try {
    const { hostname, protocol } = new URL(origin);
    return (
      protocol === "https:" &&
      (hostname === "vercel.app" || hostname.endsWith(".vercel.app"))
    );
  } catch {
    return false;
  }
};

app.use(
  cors({
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      const normalized = origin.replace(/\/+$/, "");
      if (
        allowedOrigins.includes("*") ||
        allowedOrigins.includes(normalized) ||
        (process.env.VERCEL && isVercelOrigin(normalized))
      ) {
        return callback(null, true);
      }
      return callback(null, false);
    }
  })
);

app.use(express.json({ limit: "1mb" }));

// app.use("/api", rateLimit({
//   windowMs: 15 * 60 * 1000,
//   limit: 20000
// }));

// const adminLimiter = rateLimit({
//   windowMs: 15 * 60 * 1000,
//   limit: 100000,
//   message: { message: "Too many attempts. Try again later." }
// });

// ==========================================
// 2. ADMIN SCHEMA
// ==========================================

const adminSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true
  },

  email: {
    type: String,
    required: true,
    unique: true,
    lowercase: true,
    trim: true
  },

  password: {
    type: String,
    required: true,
    select: false
  },

  accountType: {
    type: String,
    default: "admin",
    unique: true,
    immutable: true
  }

}, { timestamps: true });

// ==========================================
// 3. CATEGORY SCHEMA
// ==========================================

const categorySchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true,
    unique: true
  },

  slug: {
    type: String,
    required: true,
    unique: true
  },

  description: {
    type: String,
    default: ""
  },

  image: {
    type: String,
    default: ""
  },

  isActive: {
    type: Boolean,
    default: true
  }

}, { timestamps: true });

// ==========================================
// 4. PRODUCT SCHEMA
// ==========================================

const productSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true
  },

  description: {
    type: String,
    required: true
  },

  price: {
    type: Number,
    required: true,
    min: 0
  },

  stock: {
    type: Number,
    default: 0,
    min: 0
  },

  category: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Category",
    required: true
  },

  image: {
    type: String,
    default: ""
  },

  isActive: {
    type: Boolean,
    default: true
  },

  featured: {
    type: Boolean,
    default: false
  }

}, { timestamps: true });

productSchema.index({
  name: "text",
  description: "text"
});

productSchema.index({
  category: 1,
  isActive: 1
});

// ==========================================
// 5. ORDER SCHEMAS
// ==========================================

const orderItemSchema = new mongoose.Schema({
  product: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Product",
    required: true
  },

  name: {
    type: String,
    required: true
  },

  price: {
    type: Number,
    required: true
  },

  quantity: {
    type: Number,
    required: true,
    min: 1
  },

  image: String

}, { _id: false });

const orderSchema = new mongoose.Schema({
  orderNumber: {
    type: String,
    unique: true
  },

  customerName: {
    type: String,
    required: true,
    trim: true
  },

  email: {
    type: String,
    default: ""
  },

  phone: {
    type: String,
    required: true
  },

  address: {
    street: {
      type: String,
      required: true
    },

    city: {
      type: String,
      required: true
    },

    state: String,
    postalCode: String,

    country: {
      type: String,
      default: "Pakistan"
    }
  },

  items: {
    type: [orderItemSchema],
    required: true
  },

  totalAmount: {
    type: Number,
    required: true,
    min: 0
  },

  paymentMethod: {
    type: String,
    enum: ["COD", "Bank Transfer"],
    default: "COD"
  },

  paymentStatus: {
    type: String,
    enum: ["pending", "paid", "failed", "refunded"],
    default: "pending"
  },

  status: {
    type: String,
    enum: [
      "pending",
      "confirmed",
      "processing",
      "shipped",
      "delivered",
      "cancelled"
    ],
    default: "pending"
  }

}, { timestamps: true });

orderSchema.index({ createdAt: -1 });
orderSchema.index({ status: 1 });

// ==========================================
// 6. MODELS
// ==========================================

const Admin = mongoose.model("Admin", adminSchema);
const Category = mongoose.model("Category", categorySchema);
const Product = mongoose.model("Product", productSchema);
const Order = mongoose.model("Order", orderSchema);

function isReplicaSet() {
  const top = mongoose.connection.client?.topology;
  const type = top?.description?.type;
  return type === "ReplicaSetWithPrimary" || type === "Sharded" || Boolean(top?.description?.setName);
}

let dbPromise = null;
let indexesInitialized = false;

async function connectDB() {
  if (!process.env.MONGO_URI || !process.env.JWT_SECRET) {
    throw new Error(
      "MONGO_URI and JWT_SECRET are required. Set them in backend/.env for local runs or in the hosting provider environment settings for deployment.",
    );
  }

  if (process.env.JWT_SECRET.length < 32) {
    throw new Error("JWT_SECRET must be at least 32 characters");
  }

  if (mongoose.connection.readyState === 1) {
    return mongoose.connection;
  }

  if (!dbPromise) {
    const mongoUri = normalizeMongoUri(process.env.MONGO_URI);
    dbPromise = mongoose
      .connect(mongoUri, {
        serverSelectionTimeoutMS: 5000
      })
      .then(async (conn) => {
        if (!indexesInitialized) {
          await Promise.all([
            Admin.init(),
            Category.init(),
            Product.init(),
            Order.init()
          ]);
          indexesInitialized = true;
        }
        console.log("MongoDB connected successfully");
        return conn;
      })
      .finally(() => {
        dbPromise = null;
      });
  }

  return dbPromise;
}

// Ensure database is connected before handling any /api route (serverless safe)
app.use("/api", async (req, res, next) => {
  try {
    await connectDB();
    next();
  } catch (error) {
    console.error("Database connection error:", error.message);
    res.status(500).json({
      success: false,
      message: error.message || "Database connection failed"
    });
  }
});

// ==========================================
// 7. ADMIN AUTH MIDDLEWARE
// ==========================================

async function adminAuth(req, res, next) {
  const authorization = req.headers.authorization || "";
  const [scheme, token] = authorization.split(" ");

  if (scheme !== "Bearer" || !token) {
    return res.status(401).json({
      message: "Admin authentication required"
    });
  }

  try {
    const decoded = jwt.verify(
      token,
      process.env.JWT_SECRET
    );

    if (decoded.role !== "admin" || !decoded.sub) {
      return res.status(403).json({
        message: "Admin access denied"
      });
    }

    const admin = await Admin.findById(decoded.sub)
      .select("name email");

    if (!admin) {
      return res.status(401).json({
        message: "Admin account not found"
      });
    }

    req.admin = {
      id: admin._id,
      name: admin.name,
      email: admin.email,
      role: "admin"
    };

    next();

  } catch (error) {
    return res.status(401).json({
      message: "Invalid or expired token"
    });
  }
}

// ==========================================
// 8. CREATE FIRST ADMIN API
// ==========================================

// POST /api/admin/create
// Only one admin can ever be created.

app.post("/api/admin/create", async (req, res) => {
  try {
    const { name, email, password, setupKey } = req.body;

    if (!process.env.ADMIN_SETUP_KEY) {
      return res.status(503).json({
        message: "Admin setup is not configured"
      });
    }

    if (setupKey !== process.env.ADMIN_SETUP_KEY) {
      return res.status(403).json({
        message: "Invalid setup key"
      });
    }

    if (!name?.trim() || !email?.trim() || !password) {
      return res.status(400).json({
        message: "All fields are required"
      });
    }

    if (password.length < 12) {
      return res.status(400).json({
        message: "Password must be at least 12 characters"
      });
    }

    const normalizedEmail = email.trim().toLowerCase();

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      return res.status(400).json({
        message: "Invalid email address"
      });
    }

    // Check existing admin.
    const existingAdmin = await Admin.findOne({});

    if (existingAdmin) {
      return res.status(409).json({
        message: "Admin already exists. Registration is closed."
      });
    }

    const hashedPassword = await bcrypt.hash(password, 12);

    // Unique accountType index prevents concurrent creation.
    const admin = await Admin.create({
      name: name.trim(),
      email: normalizedEmail,
      password: hashedPassword,
      accountType: "admin"
    });

    res.status(201).json({
      success: true,
      message: "Admin created successfully",

      admin: {
        id: admin._id,
        name: admin.name,
        email: admin.email,
        role: "admin"
      }
    });

  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({
        message: "An admin account already exists"
      });
    }

    console.error(error);

    res.status(500).json({
      message: "Admin creation failed"
    });
  }
});

// ==========================================
// 9. ADMIN LOGIN
// ==========================================

// POST /api/admin/login

app.post("/api/admin/login", async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email?.trim() || !password) {
      return res.status(400).json({
        message: "Email and password are required"
      });
    }

    const admin = await Admin.findOne({
      email: email.trim().toLowerCase()
    }).select("+password");

    if (!admin) {
      return res.status(401).json({
        message: "Invalid email or password"
      });
    }

    const passwordMatch = await bcrypt.compare(
      password,
      admin.password
    );

    if (!passwordMatch) {
      return res.status(401).json({
        message: "Invalid email or password"
      });
    }

    const token = jwt.sign(
      {
        sub: admin._id.toString(),
        role: "admin"
      },
      process.env.JWT_SECRET,
      {
        expiresIn: process.env.JWT_EXPIRES_IN || "1d"
      }
    );

    res.json({
      success: true,
      message: "Login successful",
      token,

      admin: {
        id: admin._id,
        name: admin.name,
        email: admin.email,
        role: "admin"
      }
    });

  } catch (error) {
    console.error(error);

    res.status(500).json({
      message: "Login failed"
    });
  }
});

// ==========================================
// 10. VERIFY ADMIN
// ==========================================

app.get("/api/admin/verify", adminAuth, (req, res) => {
  res.json({
    authenticated: true,
    admin: req.admin
  });
});

// ==========================================
// 11. ADMIN LOGOUT
// ==========================================

app.post("/api/admin/logout", adminAuth, (req, res) => {
  res.json({
    success: true,
    message: "Logout successful. Remove JWT from client."
  });
});

// ==========================================
// 12. PUBLIC PRODUCTS
// ==========================================

// GET ALL PRODUCTS

app.get("/api/products", async (req, res) => {
  try {
    const {
      search,
      category,
      minPrice,
      maxPrice,
      featured,
      page = 1,
      limit = 100
    } = req.query;

    const filter = {
      isActive: true
    };

    if (search?.trim()) {
      filter.$text = {
        $search: search.trim()
      };
    }

    if (category) {
      if (!mongoose.isValidObjectId(category)) {
        return res.status(400).json({
          message: "Invalid category ID"
        });
      }

      filter.category = category;
    }

    if (featured !== undefined) {
      filter.featured = featured === "true";
    }

    if (minPrice !== undefined || maxPrice !== undefined) {
      const min = minPrice === undefined ? 0 : Number(minPrice);
      const max = maxPrice === undefined ? Infinity : Number(maxPrice);

      if (
        !Number.isFinite(min) ||
        min < 0 ||
        (max !== Infinity && (!Number.isFinite(max) || max < min))
      ) {
        return res.status(400).json({
          message: "Invalid price range"
        });
      }

      filter.price = { $gte: min };

      if (max !== Infinity) {
        filter.price.$lte = max;
      }
    }

    const currentPage = Math.max(1, Number(page) || 1);
    const perPage = Math.min(100, Math.max(1, Number(limit) || 100));

    const [products, total] = await Promise.all([
      Product.find(filter)
        .populate("category", "name slug")
        .sort({ createdAt: -1 })
        .skip((currentPage - 1) * perPage)
        .limit(perPage),

      Product.countDocuments(filter)
    ]);

    res.json({
      success: true,
      total,
      products,

      pagination: {
        page: currentPage,
        limit: perPage,
        pages: Math.ceil(total / perPage)
      }
    });

  } catch (error) {
    res.status(500).json({
      message: error.message
    });
  }
});

// GET SINGLE PRODUCT

app.get("/api/products/:id", async (req, res) => {
  try {
    const product = await Product.findOne({
      _id: req.params.id,
      isActive: true
    }).populate("category");

    if (!product) {
      return res.status(404).json({
        message: "Product not found"
      });
    }

    res.json({ product });

  } catch (error) {
    res.status(400).json({
      message: "Invalid product ID"
    });
  }
});

// ==========================================
// 13. PUBLIC CATEGORIES
// ==========================================

app.get("/api/categories", async (req, res) => {
  try {
    const categories = await Category.find({
      isActive: true
    }).sort({ name: 1 });

    res.json({
      total: categories.length,
      categories
    });

  } catch (error) {
    res.status(500).json({
      message: error.message
    });
  }
});

// ==========================================
// 14. ADMIN PRODUCT MANAGEMENT
// ==========================================

// CREATE PRODUCT

app.post("/api/admin/products", adminAuth, async (req, res) => {
  try {
    const {
      name,
      description,
      price,
      stock,
      category,
      image,
      featured
    } = req.body;

    if (!name?.trim() || !description?.trim() ||
        price === undefined || !category) {
      return res.status(400).json({
        message: "Name, description, price and category required"
      });
    }

    if (
      !Number.isFinite(Number(price)) ||
      Number(price) < 0 ||
      !Number.isInteger(Number(stock ?? 0)) ||
      Number(stock ?? 0) < 0
    ) {
      return res.status(400).json({
        message: "Invalid price or stock"
      });
    }

    if (!mongoose.isValidObjectId(category)) {
      return res.status(400).json({
        message: "Invalid category ID"
      });
    }

    const categoryExists = await Category.exists({
      _id: category,
      isActive: true
    });

    if (!categoryExists) {
      return res.status(400).json({
        message: "Category does not exist"
      });
    }

    const product = await Product.create({
      name: name.trim(),
      description,
      price: Number(price),
      stock: Number(stock ?? 0),
      category,
      image,
      featured: Boolean(featured)
    });

    res.status(201).json({
      message: "Product created successfully",
      product
    });

  } catch (error) {
    res.status(400).json({
      message: error.message
    });
  }
});

// UPDATE PRODUCT

app.put("/api/admin/products/:id", adminAuth, async (req, res) => {
  try {
    const allowed = [
      "name",
      "description",
      "price",
      "stock",
      "category",
      "image",
      "featured",
      "isActive"
    ];

    const updates = {};

    for (const key of allowed) {
      if (req.body[key] !== undefined) {
        updates[key] = req.body[key];
      }
    }

    if (updates.price !== undefined) {
      if (!Number.isFinite(Number(updates.price)) || Number(updates.price) < 0) {
        return res.status(400).json({
          message: "Invalid price"
        });
      }

      updates.price = Number(updates.price);
    }

    if (updates.stock !== undefined) {
      if (!Number.isInteger(Number(updates.stock)) || Number(updates.stock) < 0) {
        return res.status(400).json({
          message: "Invalid stock"
        });
      }

      updates.stock = Number(updates.stock);
    }

    if (updates.category) {
      if (!mongoose.isValidObjectId(updates.category)) {
        return res.status(400).json({
          message: "Invalid category"
        });
      }

      const exists = await Category.exists({
        _id: updates.category,
        isActive: true
      });

      if (!exists) {
        return res.status(400).json({
          message: "Category does not exist"
        });
      }
    }

    const product = await Product.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true, runValidators: true }
    );

    if (!product) {
      return res.status(404).json({
        message: "Product not found"
      });
    }

    res.json({
      message: "Product updated successfully",
      product
    });

  } catch (error) {
    res.status(400).json({
      message: error.message
    });
  }
});

// DELETE PRODUCT (SOFT DELETE)

app.delete("/api/admin/products/:id", adminAuth, async (req, res) => {
  try {
    const product = await Product.findByIdAndUpdate(
      req.params.id,
      { isActive: false },
      { new: true }
    );

    if (!product) {
      return res.status(404).json({
        message: "Product not found"
      });
    }

    res.json({
      message: "Product removed from store"
    });

  } catch (error) {
    res.status(400).json({
      message: error.message
    });
  }
});

// ==========================================
// 15. ADMIN CATEGORY MANAGEMENT
// ==========================================

// CREATE CATEGORY

app.post("/api/admin/categories", adminAuth, async (req, res) => {
  try {
    const { name, description, image } = req.body;

    if (!name?.trim()) {
      return res.status(400).json({
        message: "Category name is required"
      });
    }

    const slug = name.trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");

    const category = await Category.create({
      name: name.trim(),
      slug,
      description,
      image
    });

    res.status(201).json({
      message: "Category created successfully",
      category
    });

  } catch (error) {
    res.status(400).json({
      message: error.message
    });
  }
});

// UPDATE CATEGORY

app.put("/api/admin/categories/:id", adminAuth, async (req, res) => {
  try {
    const updates = {};

    if (req.body.name !== undefined) {
      if (!req.body.name.trim()) {
        return res.status(400).json({
          message: "Category name cannot be empty"
        });
      }

      updates.name = req.body.name.trim();

      updates.slug = updates.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
    }

    for (const key of ["description", "image", "isActive"]) {
      if (req.body[key] !== undefined) {
        updates[key] = req.body[key];
      }
    }

    const category = await Category.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true, runValidators: true }
    );

    if (!category) {
      return res.status(404).json({
        message: "Category not found"
      });
    }

    res.json({
      message: "Category updated successfully",
      category
    });

  } catch (error) {
    res.status(400).json({
      message: error.message
    });
  }
});

// DELETE CATEGORY (SOFT DELETE)

app.delete("/api/admin/categories/:id", adminAuth, async (req, res) => {
  try {
    const category = await Category.findByIdAndUpdate(
      req.params.id,
      { isActive: false },
      { new: true }
    );

    if (!category) {
      return res.status(404).json({
        message: "Category not found"
      });
    }

    res.json({
      message: "Category deactivated"
    });

  } catch (error) {
    res.status(400).json({
      message: error.message
    });
  }
});

// ==========================================
// 16. PUBLIC CUSTOMER ORDER SYSTEM
// NO CUSTOMER LOGIN REQUIRED
// ==========================================

app.post("/api/orders", async (req, res) => {
  try {
    const {
      customerName,
      email,
      phone,
      address,
      items,
      paymentMethod = "COD"
    } = req.body;

    if (
      !customerName?.trim() ||
      !phone?.trim() ||
      !address?.street?.trim() ||
      !address?.city?.trim() ||
      !Array.isArray(items) ||
      items.length === 0
    ) {
      return res.status(400).json({
        message: "Customer details, address and cart items required"
      });
    }

    if (!["COD", "Bank Transfer"].includes(paymentMethod)) {
      return res.status(400).json({
        message: "Invalid payment method"
      });
    }

    // Combine duplicate products.
    const quantities = new Map();

    for (const item of items) {
      if (
        !mongoose.isValidObjectId(item.product) ||
        !Number.isInteger(item.quantity) ||
        item.quantity < 1
      ) {
        return res.status(400).json({
          message: "Invalid product or quantity"
        });
      }

      const id = item.product.toString();

      quantities.set(
        id,
        (quantities.get(id) || 0) + item.quantity
      );
    }

    if ([...quantities.values()].some(q => q > 100)) {
      return res.status(400).json({
        message: "Maximum quantity per product is 100"
      });
    }

    let order;

    if (isReplicaSet()) {
      const session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          const orderItems = [];
          let totalAmount = 0;

          for (const [productId, quantity] of quantities) {
            const product = await Product.findOneAndUpdate(
              {
                _id: productId,
                isActive: true,
                stock: { $gte: quantity }
              },
              {
                $inc: { stock: -quantity }
              },
              {
                returnDocument: "after",
                session
              }
            );

            if (!product) {
              const exists = await Product.findById(productId);
              if (!exists || !exists.isActive) {
                throw new Error("One or more items in your cart are no longer available in store. Please refresh your cart.");
              } else {
                throw new Error(`Insufficient stock for "${exists.name}". Only ${exists.stock} available.`);
              }
            }

            orderItems.push({
              product: product._id,
              name: product.name,
              price: product.price,
              quantity,
              image: product.image
            });

            totalAmount += product.price * quantity;
          }

          const orderNumber =
            "ORD-" + Date.now() + "-" +
            Math.floor(1000 + Math.random() * 9000);

          const created = await Order.create(
            [{
              orderNumber,
              customerName: customerName.trim(),
              email: email || "",
              phone: phone.trim(),
              address,
              items: orderItems,
              totalAmount,
              paymentMethod,
              paymentStatus: "pending",
              status: "pending"
            }],
            { session }
          );

          order = created[0];
        });
      } finally {
        await session.endSession();
      }
    } else {
      // Standalone MongoDB atomic stock updates with manual rollback on failure
      const orderItems = [];
      let totalAmount = 0;
      const decremented = [];

      try {
        for (const [productId, quantity] of quantities) {
          const product = await Product.findOneAndUpdate(
            {
              _id: productId,
              isActive: true,
              stock: { $gte: quantity }
            },
            {
              $inc: { stock: -quantity }
            },
            {
              returnDocument: "after"
            }
          );

          if (!product) {
            const exists = await Product.findById(productId);
            if (!exists || !exists.isActive) {
              throw new Error("One or more items in your cart are no longer available in store. Please refresh your cart.");
            } else {
              throw new Error(`Insufficient stock for "${exists.name}". Only ${exists.stock} available.`);
            }
          }

          decremented.push({ productId, quantity });

          orderItems.push({
            product: product._id,
            name: product.name,
            price: product.price,
            quantity,
            image: product.image
          });

          totalAmount += product.price * quantity;
        }

        const orderNumber =
          "ORD-" + Date.now() + "-" +
          Math.floor(1000 + Math.random() * 9000);

        order = await Order.create({
          orderNumber,
          customerName: customerName.trim(),
          email: email || "",
          phone: phone.trim(),
          address,
          items: orderItems,
          totalAmount,
          paymentMethod,
          paymentStatus: "pending",
          status: "pending"
        });

      } catch (err) {
        // Rollback any successfully decremented stocks
        for (const { productId, quantity } of decremented) {
          await Product.updateOne(
            { _id: productId },
            { $inc: { stock: quantity } }
          ).catch(() => {});
        }
        throw err;
      }
    }

    res.status(201).json({
      success: true,
      message: "Order placed successfully",

      order: {
        orderNumber: order.orderNumber,
        totalAmount: order.totalAmount,
        status: order.status
      }
    });

  } catch (error) {
    res.status(400).json({
      message: error.message
    });
  }
});

// ==========================================
// 17. ADMIN ORDER MANAGEMENT
// ==========================================

// GET ALL ORDERS

app.get("/api/admin/orders", adminAuth, async (req, res) => {
  try {
    const {
      status,
      search,
      page = 1,
      limit = 50
    } = req.query;

    const filter = {};

    if (status) {
      filter.status = status;
    }

    if (search?.trim()) {
      const escaped = search.trim()
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

      filter.$or = [
        { orderNumber: { $regex: escaped, $options: "i" } },
        { customerName: { $regex: escaped, $options: "i" } },
        { phone: { $regex: escaped, $options: "i" } }
      ];
    }

    const currentPage = Math.max(1, Number(page) || 1);
    const perPage = Math.min(100, Math.max(1, Number(limit) || 50));

    const [orders, total] = await Promise.all([
      Order.find(filter)
        .sort({ createdAt: -1 })
        .skip((currentPage - 1) * perPage)
        .limit(perPage),

      Order.countDocuments(filter)
    ]);

    res.json({
      total,
      orders,

      pagination: {
        page: currentPage,
        pages: Math.ceil(total / perPage)
      }
    });

  } catch (error) {
    res.status(500).json({
      message: error.message
    });
  }
});

// GET SINGLE ORDER

app.get("/api/admin/orders/:id", adminAuth, async (req, res) => {
  try {
    const order = await Order.findById(req.params.id)
      .populate("items.product", "name image");

    if (!order) {
      return res.status(404).json({
        message: "Order not found"
      });
    }

    res.json({ order });

  } catch (error) {
    res.status(400).json({
      message: "Invalid order ID"
    });
  }
});

// UPDATE ORDER STATUS

app.put("/api/admin/orders/:id/status", adminAuth, async (req, res) => {
  try {
    const allowedStatuses = [
      "pending",
      "confirmed",
      "processing",
      "shipped",
      "delivered",
      "cancelled"
    ];

    if (!allowedStatuses.includes(req.body.status)) {
      return res.status(400).json({
        message: "Invalid order status"
      });
    }

    const order = await Order.findById(req.params.id);

    if (!order) {
      return res.status(404).json({
        message: "Order not found"
      });
    }

    // Restore stock when an order is cancelled.
    if (req.body.status === "cancelled" && order.status !== "cancelled") {
      if (order.status === "delivered") {
        return res.status(400).json({
          message: "Delivered orders cannot be cancelled"
        });
      }

      if (isReplicaSet()) {
        const session = await mongoose.startSession();
        try {
          await session.withTransaction(async () => {
            const current = await Order.findById(req.params.id)
              .session(session);

            if (!current || current.status === "cancelled") {
              throw new Error("Order already cancelled or not found");
            }

            for (const item of current.items) {
              await Product.updateOne(
                { _id: item.product },
                { $inc: { stock: item.quantity } },
                { session }
              );
            }

            current.status = "cancelled";
            await current.save({ session });
          });
        } finally {
          await session.endSession();
        }
      } else {
        const current = await Order.findById(req.params.id);

        if (!current || current.status === "cancelled") {
          return res.status(400).json({
            message: "Order already cancelled or not found"
          });
        }

        for (const item of current.items) {
          await Product.updateOne(
            { _id: item.product },
            { $inc: { stock: item.quantity } }
          );
        }

        current.status = "cancelled";
        await current.save();
      }

      return res.json({
        message: "Order cancelled and stock restored"
      });
    }

    order.status = req.body.status;
    await order.save();

    res.json({
      message: "Order status updated",
      order
    });

  } catch (error) {
    res.status(400).json({
      message: error.message
    });
  }
});

// UPDATE PAYMENT STATUS

app.put("/api/admin/orders/:id/payment", adminAuth, async (req, res) => {
  try {
    const allowed = [
      "pending",
      "paid",
      "failed",
      "refunded"
    ];

    if (!allowed.includes(req.body.paymentStatus)) {
      return res.status(400).json({
        message: "Invalid payment status"
      });
    }

    const order = await Order.findByIdAndUpdate(
      req.params.id,
      { paymentStatus: req.body.paymentStatus },
      { new: true }
    );

    if (!order) {
      return res.status(404).json({
        message: "Order not found"
      });
    }

    res.json({
      message: "Payment status updated",
      order
    });

  } catch (error) {
    res.status(400).json({
      message: error.message
    });
  }
});

// ==========================================
// 18. ADMIN DASHBOARD STATISTICS
// ==========================================

app.get("/api/admin/dashboard", adminAuth, async (req, res) => {
  try {
    const [
      totalProducts,
      activeProducts,
      totalCategories,
      totalOrders,
      pendingOrders,
      deliveredOrders,
      revenueResult,
      recentOrders
    ] = await Promise.all([
      Product.countDocuments(),

      Product.countDocuments({
        isActive: true
      }),

      Category.countDocuments({
        isActive: true
      }),

      Order.countDocuments(),

      Order.countDocuments({
        status: "pending"
      }),

      Order.countDocuments({
        status: "delivered"
      }),

      Order.aggregate([
        {
          $match: {
            paymentStatus: "paid",
            status: { $ne: "cancelled" }
          }
        },
        {
          $group: {
            _id: null,
            total: { $sum: "$totalAmount" }
          }
        }
      ]),

      Order.find()
        .sort({ createdAt: -1 })
        .limit(5)
    ]);

    res.json({
      statistics: {
        totalProducts,
        activeProducts,
        totalCategories,
        totalOrders,
        pendingOrders,
        deliveredOrders,
        revenue: revenueResult[0]?.total || 0
      },

      recentOrders
    });

  } catch (error) {
    res.status(500).json({
      message: error.message
    });
  }
});

// ==========================================
// 19. HEALTH CHECK
// ==========================================

app.get("/", (req, res) => {
  res.json({
    success: true,
    message: "E-Commerce Store API is running",
    databaseConfigured: Boolean(process.env.MONGO_URI && process.env.JWT_SECRET)
  });
});

// ==========================================
// 20. ERROR HANDLING
// ==========================================

app.use((req, res) => {
  res.status(404).json({
    message: "Route not found"
  });
});

app.use((error, req, res, next) => {
  console.error(error);

  res.status(500).json({
    message: "Internal server error"
  });
});

// ==========================================
// 21. CONNECT DATABASE & START SERVER
// ==========================================

if (!process.env.VERCEL) {
  connectDB()
    .then(() => {
      app.listen(PORT, () => {
        console.log(`Server running at http://localhost:${PORT}`);
        console.log("Admin creation: POST /api/admin/create");
        console.log("Admin login: POST /api/admin/login");
        console.log("Customer registration: Disabled");
      });
    })
    .catch((error) => {
      console.error("Server startup error:", error.message);
      process.exit(1);
    });
}

export default app;
