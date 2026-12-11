// api/cleanup.ts
import type { VercelRequest, VercelResponse } from '@vercel/node';
import * as admin from 'firebase-admin';

// ─── Firebase Admin init ───────
if (!admin.apps.length) {
  const serviceAccountBase64 = process.env.FIREBASE_SERVICE_ACCOUNT_BASE64;
  if (!serviceAccountBase64) throw new Error('Missing FIREBASE_SERVICE_ACCOUNT_BASE64');
  const serviceAccount = JSON.parse(Buffer.from(serviceAccountBase64, 'base64').toString('utf-8'));
  admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
}

const db = admin.firestore();

// ✅ NEW: Helper function to safely delete documents in chunks of 400
// This prevents the "maximum 500 writes allowed per request" error.
async function deleteInChunks(docs: admin.firestore.QueryDocumentSnapshot[]) {
  let deletedCount = 0;
  const CHUNK_SIZE = 400;

  for (let i = 0; i < docs.length; i += CHUNK_SIZE) {
    const chunk = docs.slice(i, i + CHUNK_SIZE);
    const batch = db.batch();
    
    chunk.forEach((doc) => {
      batch.delete(doc.ref);
    });
    
    await batch.commit();
    deletedCount += chunk.length;
  }
  
  return deletedCount;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  // Security: Only allow Vercel Cron to run this
  if (req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const now = new Date();
  
  // Calculate cut-off dates
  const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const fortyFiveDaysAgo = new Date(now.getTime() - 45 * 24 * 60 * 60 * 1000);

  let deletedCounts = { notifications: 0, news: 0 };
  let errors: string[] = [];

  try {
    // 1. Delete Read Notifications older than 7 days
    try {
      const readNotifSnap = await db.collectionGroup('notifications')
        .where('isRead', '==', true)
        .where('createdAt', '<', sevenDaysAgo)
        .get();
        
      deletedCounts.notifications += await deleteInChunks(readNotifSnap.docs);
    } catch (e: any) {
      errors.push(`Read notifications cleanup failed: ${e.message}`);
      console.error('❌ Read notifications error:', e);
    }

    // 2. Delete Unread Notifications older than 30 days
    try {
      const unreadNotifSnap = await db.collectionGroup('notifications')
        .where('isRead', '==', false)
        .where('createdAt', '<', thirtyDaysAgo)
        .get();
        
      deletedCounts.notifications += await deleteInChunks(unreadNotifSnap.docs);
    } catch (e: any) {
      errors.push(`Unread notifications cleanup failed: ${e.message}`);
      console.error('❌ Unread notifications error:', e);
    }
    
    // 3. Delete old News older than 45 days
    try {
      const newsSnap = await db.collection('news')
        .where('publishDate', '<', fortyFiveDaysAgo)
        .get();
        
      deletedCounts.news += await deleteInChunks(newsSnap.docs);
    } catch (e: any) {
      errors.push(`News cleanup failed: ${e.message}`);
      console.error('❌ News error:', e);
    }

    return res.status(200).json({ 
      success: errors.length === 0, 
      message: errors.length === 0 ? 'Cleanup completed successfully' : 'Cleanup completed with some errors',
      deleted: deletedCounts,
      errors: errors.length > 0 ? errors : undefined
    });

  } catch (error: any) {
    console.error('Critical cleanup error:', error);
    return res.status(500).json({ error: error.message });
  }
}