import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import mongoose from "mongoose";

function parseEnvFile(contents) {
  const values = {};
  for (const line of contents.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)?\s*$/);
    if (!match) continue;
    let value = (match[2] ?? "").trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, "");
    }
    values[match[1]] = value;
  }
  return values;
}

async function main() {
  let fileEnv = {};
  try {
    fileEnv = parseEnvFile(await readFile(resolve(process.cwd(), ".env.local"), "utf8"));
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  const uri = process.env.MONGODB_URI || fileEnv.MONGODB_URI;
  if (!uri) throw new Error("MONGODB_URI was not found in the environment or .env.local.");

  try {
    await mongoose.connect(uri);
    const payments = mongoose.connection.collection("payments");
    const indexName = "provider_1_transactionId_1";
    const before = await payments.indexes();
    console.log("Current payments indexes:", before);

    if (before.some((index) => index.name === indexName)) {
      await payments.dropIndex(indexName);
      console.log(`Dropped existing index ${indexName}.`);
    } else {
      console.log(`Index ${indexName} does not exist; no drop needed.`);
    }

    await payments.createIndex(
      { provider: 1, transactionId: 1 },
      {
        unique: true,
        name: indexName,
        partialFilterExpression: { transactionId: { $type: "string" } },
      },
    );
    console.log(`Created partial unique index ${indexName}.`);
    console.log("Final payments indexes:", await payments.indexes());
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error) => {
  console.error("Payment index migration failed:", error);
  process.exitCode = 1;
});
