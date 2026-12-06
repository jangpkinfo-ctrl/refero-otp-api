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

  // Decode the Base64 string back into a JSON object
  const serviceAccount = JSON.parse(
    Buffer.from(serviceAccountBase64, 'base64').toString('utf-8')
  );

  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
  });
}

const db = admin.firestore();

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // Security check
  if (req.headers['x-internal-key'] !== process.env.INTERNAL_API_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { userId, title, body, type, actionRoute } = req.body;
  if (!userId || !title || !body) {
    return res.status(400).json({ error: 'Missing fields' });
  }

  try {
    const userRef = db.collection('users').doc(userId);
    const userDoc = await userRef.get();

    if (!userDoc.exists) {
      return res.status(404).json({ error: 'User not found' });
    }

    const userData = userDoc.data() ?? {};
    const fcmToken = userData.fcmToken as string | undefined;

    // ─── 1. Save to Notification Center (Inbox) — always succeeds ────
    let inboxSaved = false;
    try {
      await userRef.collection('notifications').add({
        title,
        body,
        type: type || 'general',
        actionRoute: actionRoute || '/dashboard',
        isRead: false,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      inboxSaved = true;
    } catch (e) {
      console.error('Failed to save to inbox:', e);
    }

    // ─── 2. Send Push Notification ────
    let pushSent = false;
    let pushError: string | null = null;

    if (fcmToken) {
      try {
        await admin.messaging().send({
          token: fcmToken,
          notification: {
            title,
            body,
          },
          data: {
            actionRoute: actionRoute || '/dashboard',
            type: type || 'general',
          },
          android: {
            priority: 'high',
            notification: {
              channelId: 'high_importance_channel',
              sound: 'default',
              icon: 'ic_notification', // ✅ Matches your Flutter drawable
              defaultVibrateTimings: true,
              priority: 'high',
            },
          },
          // ✅ iOS support
          apns: {
            payload: {
              aps: {
                alert: { title, body },
                sound: 'default',
                badge: 1,
              },
            },
          },
        });
        pushSent = true;
      } catch (e: any) {
        pushError = e.code || e.message;
        console.error('FCM send failed:', e.code, e.message);

        // ✅ Cleanup: remove dead tokens so we don't retry them forever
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

    // ─── 3. Return success even if push failed ────
    return res.status(200).json({
      success: true,
      inboxSaved,
      pushSent,
      pushError,
    });

  } catch (error: any) {
    console.error('Notification error:', error);
    return res.status(500).json({ error: error.message });
  }
}