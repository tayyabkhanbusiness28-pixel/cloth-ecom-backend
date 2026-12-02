import "dotenv/config";
import mongoose from "mongoose";
import { execFileSync } from "node:child_process";

const atlasUri = process.env.ATLAS_MONGO_URI;
const localUri = process.env.MONGO_URI;
const resume = process.argv.includes("--resume");

if (!localUri) {
  console.error("MONGO_URI is missing. Set it in backend/.env.");
  process.exit(1);
}

if (!atlasUri) {
  console.error("ATLAS_MONGO_URI is missing. Set it in your environment or backend/.env.");
  process.exit(1);
}

const parsedLocalUri = new URL(localUri);
const parsedAtlasUri = new URL(atlasUri);
const localHost = parsedLocalUri.hostname.toLowerCase();
const atlasHost = parsedAtlasUri.hostname.toLowerCase();

if (!["localhost", "127.0.0.1", "::1"].includes(localHost)) {
  console.error("MONGO_URI must point to a local MongoDB instance for this migration.");
  process.exit(1);
}

if (["localhost", "127.0.0.1", "::1"].includes(atlasHost)) {
  console.error("ATLAS_MONGO_URI points to localhost. Refusing to migrate into the source database.");
  process.exit(1);
}

if (!parsedAtlasUri.pathname || parsedAtlasUri.pathname === "/") {
  parsedAtlasUri.pathname = "/ecommerce";
}

const sourceConnection = mongoose.createConnection(localUri, {
  serverSelectionTimeoutMS: 10000,
});
let destinationConnection;

const resolveAtlasUriOnWindows = () => {
  if (process.platform !== "win32") {
    throw new Error(
      "Windows could not resolve Atlas SRV records here. Use the standard (mongodb://) connection string from Atlas instead.",
    );
  }

  const host = parsedAtlasUri.hostname;
  if (!/^[a-z0-9.-]+$/i.test(host)) {
    throw new Error("The Atlas hostname contains unsupported characters.");
  }

  const queryPowerShellJson = (query) => {
    const script = `${query} | ConvertTo-Json -Compress`;
    const output = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
    return output ? JSON.parse(output) : null;
  };

  const srvRecords = queryPowerShellJson(
    `Resolve-DnsName -Type SRV -Name '_mongodb._tcp.${host}' | ` +
      "Select-Object NameTarget, Port",
  );
  const targets = (Array.isArray(srvRecords) ? srvRecords : [srvRecords])
    .filter(Boolean)
    .map((record) => `${record.NameTarget}:${record.Port}`);
  if (!targets.length) {
    throw new Error("Windows DNS returned no Atlas shard addresses.");
  }

  const txtRecords = queryPowerShellJson(
    `Resolve-DnsName -Type TXT -Name '${host}' | ` +
      "ForEach-Object { $_.Strings -join '' }",
  );
  const txt = (Array.isArray(txtRecords) ? txtRecords : [txtRecords])
    .filter(Boolean)
    .join("");
  const options = new URLSearchParams(parsedAtlasUri.searchParams);
  options.set("tls", "true");
  for (const [key, value] of new URLSearchParams(txt)) {
    options.set(key, value);
  }

  const auth = parsedAtlasUri.username
    ? `${parsedAtlasUri.username}:${parsedAtlasUri.password}@`
    : "";
  const database = parsedAtlasUri.pathname.replace(/^\//, "");
  return `mongodb://${auth}${targets.join(",")}/${database}?${options.toString()}`;
};

const copyIndexOptions = (index) => {
  const allowedOptions = new Set([
    "name",
    "unique",
    "sparse",
    "expireAfterSeconds",
    "partialFilterExpression",
    "collation",
    "wildcardProjection",
    "hidden",
    "weights",
    "default_language",
    "language_override",
    "textIndexVersion",
    "2dsphereIndexVersion",
    "bits",
    "min",
    "max",
    "bucketSize",
    "storageEngine",
  ]);
  return Object.fromEntries(
    Object.entries(index).filter(([key]) => allowedOptions.has(key)),
  );
};

try {
  const source = await sourceConnection.asPromise();
  destinationConnection = mongoose.createConnection(parsedAtlasUri.toString(), {
    serverSelectionTimeoutMS: 15000,
  });
  let destination;
  try {
    destination = await destinationConnection.asPromise();
  } catch (error) {
    await destinationConnection.close().catch(() => {});
    if (!parsedAtlasUri.protocol.startsWith("mongodb+srv") || !/querySrv/i.test(error.message)) {
      throw error;
    }

    console.log("Node SRV lookup failed; resolving Atlas hosts with Windows DNS instead.");
    const fallbackUri = resolveAtlasUriOnWindows();
    destinationConnection = mongoose.createConnection(fallbackUri, {
      serverSelectionTimeoutMS: 15000,
    });
    destination = await destinationConnection.asPromise();
  }
  const sourceDb = source.db;
  const destinationDb = destination.db;
  const sourceCollections = await sourceDb.listCollections().toArray();
  const plans = [];

  for (const collectionInfo of sourceCollections) {
    if (collectionInfo.type !== "collection") continue;

    const sourceCollection = sourceDb.collection(collectionInfo.name);
    const destinationCollection = destinationDb.collection(collectionInfo.name);
    const [documents, destinationCount] = await Promise.all([
      sourceCollection.find({}).toArray(),
      destinationCollection.countDocuments(),
    ]);

    if (destinationCount > 0 && !resume) {
      throw new Error(
        `Destination collection "${collectionInfo.name}" already has ${destinationCount} document(s). ` +
          "Use a fresh empty database, or pass --resume to upsert source documents by _id.",
      );
    }

    const indexes = (await sourceCollection.listIndexes().toArray())
      .filter((index) => index.name !== "_id_")
      .map((index) => ({ key: index.key, options: copyIndexOptions(index) }));

    plans.push({
      name: collectionInfo.name,
      options: collectionInfo.options ?? {},
      documents,
      indexes,
    });
  }

  const totalDocuments = plans.reduce((sum, plan) => sum + plan.documents.length, 0);
  console.log(
    `Copying ${totalDocuments} document(s) across ${plans.length} collection(s) ` +
      `from "${sourceDb.databaseName}" to "${destinationDb.databaseName}".`,
  );

  for (const plan of plans) {
    const alreadyExists = await destinationDb
      .listCollections({ name: plan.name }, { nameOnly: true })
      .hasNext();
    if (!alreadyExists) {
      await destinationDb.createCollection(plan.name, plan.options);
    }

    const destinationCollection = destinationDb.collection(plan.name);
    if (resume) {
      for (let offset = 0; offset < plan.documents.length; offset += 500) {
        const batch = plan.documents.slice(offset, offset + 500);
        if (batch.length) {
          await destinationCollection.bulkWrite(
            batch.map((document) => ({
              replaceOne: {
                filter: { _id: document._id },
                replacement: document,
                upsert: true,
              },
            })),
            { ordered: true },
          );
        }
      }
    } else if (plan.documents.length) {
      for (let offset = 0; offset < plan.documents.length; offset += 500) {
        await destinationCollection.insertMany(plan.documents.slice(offset, offset + 500), {
          ordered: true,
        });
      }
    }

    for (const index of plan.indexes) {
      await destinationCollection.createIndex(index.key, index.options);
    }

    const copiedCount = await destinationCollection.countDocuments();
    if (!resume && copiedCount !== plan.documents.length) {
      throw new Error(
        `Verification failed for "${plan.name}": source=${plan.documents.length}, destination=${copiedCount}.`,
      );
    }
    if (resume && copiedCount < plan.documents.length) {
      throw new Error(`Verification failed for "${plan.name}": not all source documents are present.`);
    }

    console.log(`  ${plan.name}: ${plan.documents.length} source document(s), verified`);
  }

  console.log("Migration completed successfully.");
} catch (error) {
  console.error(`Migration failed: ${error.message}`);
  if (error.name === "MongoServerSelectionError" || error.name === "MongooseServerSelectionError") {
    console.error("Check Atlas Network Access and ensure this machine can reach the cluster on TCP port 27017.");
  }
  if (!resume) {
    console.error("If the migration stopped after copying began, rerun with --resume to safely upsert by _id.");
  }
  process.exitCode = 1;
} finally {
  const connections = [sourceConnection.close()];
  if (destinationConnection) connections.push(destinationConnection.close());
  await Promise.allSettled(connections);
}
