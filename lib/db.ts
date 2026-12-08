import mongoose from 'mongoose';
import '@/models';

const NODES = [
  'ac-tbc6s5c-shard-00-00.1onmyll.mongodb.net:27017',
  'ac-tbc6s5c-shard-00-01.1onmyll.mongodb.net:27017',
  'ac-tbc6s5c-shard-00-02.1onmyll.mongodb.net:27017',
];

interface MongooseCache {
  conn: typeof mongoose | null;
  promise: Promise<typeof mongoose> | null;
}

declare global {
  var mongooseCache: MongooseCache | undefined;
}

let cached: MongooseCache = global.mongooseCache || { conn: null, promise: null };
if (!global.mongooseCache) {
  global.mongooseCache = cached;
}

async function isWritablePrimary(conn: typeof mongoose): Promise<boolean> {
  try {
    if (!conn.connection.db) return false;
    const hello = await conn.connection.db.admin().command({ hello: 1 });
    return Boolean(hello?.isWritablePrimary || hello?.ismaster);
  } catch {
    return false;
  }
}

async function connectToPrimaryNode(): Promise<typeof mongoose> {
  const username = process.env.MONGODB_USERNAME || 'aneridelxn_db_user';
  const password = process.env.MONGODB_PASSWORD || 'AHO1seq6OHfuYpmr';
  const customUri = process.env.MONGODB_URI;

  const replicaSetUri = `mongodb://${username}:${password}@${NODES.join(',')}/pg_management?ssl=true&replicaSet=atlas-10nvul-shard-0&authSource=admin&retryWrites=true&w=majority`;

  const urisToTry: string[] = [];
  if (customUri) urisToTry.push(customUri);
  if (!urisToTry.includes(replicaSetUri)) urisToTry.push(replicaSetUri);

  for (const node of NODES) {
    const directUri = `mongodb://${username}:${password}@${node}/pg_management?ssl=true&authSource=admin&directConnection=true`;
    if (!urisToTry.includes(directUri)) {
      urisToTry.push(directUri);
    }
  }

  let lastError: any = null;
  for (const uri of urisToTry) {
    try {
      const conn = await mongoose.connect(uri, {
        bufferCommands: false,
        serverSelectionTimeoutMS: 6000,
        connectTimeoutMS: 6000,
      });

      if (await isWritablePrimary(conn)) {
        console.log(`[Database] Connected to writable primary node.`);
        return conn;
      } else {
        console.log(`[Database] Connected node is secondary/standby, switching to primary...`);
        await mongoose.disconnect();
      }
    } catch (err: any) {
      lastError = err;
      try {
        if (mongoose.connection.readyState !== 0) {
          await mongoose.disconnect();
        }
      } catch {}
    }
  }

  throw lastError || new Error('Could not establish writable primary connection to MongoDB Atlas');
}

export async function connectDB(): Promise<typeof mongoose> {
  if (cached.conn && cached.conn.connection.readyState === 1) {
    if (await isWritablePrimary(cached.conn)) {
      return cached.conn;
    }
    // Cached connection stepped down to secondary during Atlas failover — force reconnect
    console.warn('[Database] Cached MongoDB connection is no longer primary; reconnecting...');
    try {
      await mongoose.disconnect();
    } catch {}
    cached.conn = null;
    cached.promise = null;
  }

  if (!cached.promise) {
    cached.promise = connectToPrimaryNode().then((m) => {
      console.log('[Database] MongoDB Writable Primary ready.');
      return m;
    });
  }

  try {
    cached.conn = await cached.promise;
  } catch (e) {
    cached.promise = null;
    throw e;
  }

  return cached.conn;
}
