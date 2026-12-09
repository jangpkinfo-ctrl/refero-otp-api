// api/send-notification.ts
import type { VercelRequest, VercelResponse } from '@vercel/node';
import * as admin from 'firebase-admin';

// ─── Firebase Admin init (Using Base64 Service Account) ───────
if (!admin.apps.length) {
  const serviceAccountBase64 = process.env.FIREBASE_SERVICE_ACCOUNT_BASE64;
  
  if (!serviceAccountBase64) {
    console.error('❌ FIREBASE_SERVICE_ACCOUNT_BASE64 is not set.');
    throw new Error('Missing FIREBASE_SERVICE_ACCOUNT_BASE64 env variable');
  }

  const serviceAccount = JSON.parse(
    Buffer.from(serviceAccountBase64, 'base64').toString('utf-8')
  );

  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
  });
}

const db = admin.firestore();

export default async function handler(req: VercelRequest, res: VercelResponse) {
  // ✅ 1. Handle CORS
  const origin = req.headers.origin;
  const allowedOrigins = [
    'http://localhost:5173',       
    'http://localhost:3000',       
    'https://www.referoglobal.com',
    'https://referoglobal.com'     
  ];

  if (origin && allowedOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  } else {
    res.setHeader('Access-Control-Allow-Origin', 'https://www.referoglobal.com');
  }
  
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,PATCH,DELETE,POST,PUT');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version'
  );

  // ✅ 2. Handle Preflight OPTIONS request
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // ✅ 3. Reject other methods
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // ✅ 4. SECURITY CHECK (Body based key)
  const { userId, userIds, topic, title, body, type, actionRoute, apiKey } = req.body;

  const providedKey = (apiKey || '').trim();
  const expectedKey = "refero_notification_key"; // 👈 HARDCODED FOR GUARANTEED SUCCESS

  if (providedKey !== expectedKey) {
    console.error('❌ Unauthorized: Key mismatch.');
    return res.status(401).json({ error: 'Unauthorized' });
  }

  if (!title || !body) {
    return res.status(400).json({ error: 'Missing title or body' });
  }
  
  if (!userId && !userIds && !topic) {
    return res.status(400).json({ error: 'Must provide userId, userIds, or topic' });
  }

  try {
    // Prepare the base FCM message payload
    const baseMessage = {
      notification: { title, body },
      data: {
        actionRoute: actionRoute || '/dashboard',
        type: type || 'general',
      },
      android: {
        priority: 'high' as const,
        notification: {
          channelId: 'high_importance_channel',
          sound: 'default',
          icon: 'ic_notification',
          defaultVibrateTimings: true,
          priority: 'high' as const,
        },
      },
      apns: {
        payload: {
          aps: {
            alert: { title, body },
            sound: 'default',
            badge: 1,
          },
        },
      },
    };

    // ─── 1. BROADCAST TO TOPIC (All Users - e.g., News) ────
    if (topic) {
      await admin.messaging().send({ ...baseMessage, topic } as admin.messaging.Message);
      return res.status(200).json({ success: true, message: `Broadcast sent to topic: ${topic}` });
    }

    // ─── 2. MULTICAST TO SPECIFIC USERS (Array of userIds - e.g., Specific News) ────
    if (userIds && Array.isArray(userIds) && userIds.length > 0) {
      const tokens: string[] = [];
      
      // Fetch tokens for all selected users in parallel
      const promises = userIds.map(async (uid: string) => {
        const userRef = db.collection('users').doc(uid);
        const userDoc = await userRef.get();
        
        if (userDoc.exists) {
          const token = userDoc.data()?.fcmToken;
          if (token) tokens.push(token);
          
          // Save to their personal inbox
          await userRef.collection('notifications').add({
            title, body, type: type || 'general', actionRoute: actionRoute || '/dashboard',
            isRead: false, createdAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        }
      });
      await Promise.all(promises);

      if (tokens.length === 0) {
        return res.status(400).json({ error: 'No valid FCM tokens found for selected users' });
      }

      // Send multicast to all gathered tokens
      const response = await admin.messaging().sendEachForMulticast({
        ...baseMessage,
        tokens: tokens,
      } as admin.messaging.MulticastMessage);
      
      return res.status(200).json({ 
        success: true, 
        sent: response.successCount, 
        failed: response.failureCount 
      });
    }

    // ─── 3. SINGLE USER (e.g., Payouts, Rejections) ────
    if (userId) {
      const userRef = db.collection('users').doc(userId);
      const userDoc = await userRef.get();

      if (!userDoc.exists) {
        return res.status(404).json({ error: 'User not found' });
      }

      const fcmToken = userDoc.data()?.fcmToken;
      
      // Save to Inbox
      let inboxSaved = false;
      try {
        await userRef.collection('notifications').add({
          title, body, type: type || 'general', actionRoute: actionRoute || '/dashboard',
          isRead: false, createdAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        inboxSaved = true;
      } catch (e) {
        console.error('Failed to save to inbox:', e);
      }

      let pushSent = false;
      let pushError: string | null = null;

      if (fcmToken) {
        try {
          await admin.messaging().send({ ...baseMessage, token: fcmToken } as admin.messaging.Message);
          pushSent = true;
        } catch (e: any) {
          pushError = e.code || e.message;
          console.error('FCM send failed:', e.code, e.message);

          if (
            e.code === 'messaging/registration-token-not-registered' ||
            e.code === 'messaging/invalid-registration-token' ||
            e.code === 'messaging/invalid-argument'
          ) {
            console.warn(`🗑️ Removing dead FCM token for ${userId}`);
            await userRef.update({ fcmToken: admin.firestore.FieldValue.delete() });
          }
        }
      } else {
        console.log(`⚠️ No FCM token found for user ${userId}`);
      }

      return res.status(200).json({
        success: true,
        inboxSaved,
        pushSent,
        pushError,
      });
    }

  } catch (error: any) {
    console.error('Notification error:', error);
    return res.status(500).json({ error: error.message });
  }
}