import type { VercelRequest, VercelResponse } from '@vercel/node';
import * as admin from 'firebase-admin';

// ─── Firebase Admin init (Reuse your existing parser) ──────────
if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert({
      projectId: process.env.FIREBASE_PROJECT_ID,
      clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
      privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
    }),
  });
}

const db = admin.firestore();

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  // Security check
  if (req.headers['x-internal-key'] !== process.env.INTERNAL_API_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { userId, title, body, type, actionRoute } = req.body;
  if (!userId || !title || !body) return res.status(400).json({ error: 'Missing fields' });

  try {
    const userRef = db.collection('users').doc(userId);
    const userDoc = await userRef.get();
    
    if (!userDoc.exists) return res.status(404).json({ error: 'User not found' });

    const fcmToken = userDoc.data()?.fcmToken;

    // 1. Save to Notification Center (Inbox)
    await userRef.collection('notifications').add({
      title,
      body,
      type: type || 'general',
      actionRoute: actionRoute || '/dashboard',
      isRead: false,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    // 2. Send Push Notification (if token exists)
    if (fcmToken) {
      await admin.messaging().send({
        token: fcmToken,
        notification: {
          title: title,
          body: body,
        },
        data: {
          actionRoute: actionRoute || '/dashboard', // Passed to Flutter for routing
        },
        android: {
          priority: 'high',
          notification: {
            channelId: 'high_importance_channel', // We will set this up in Flutter
            sound: 'default',
          },
        },
      });
    }

    return res.status(200).json({ success: true });
  } catch (error: any) {
    console.error('Notification error:', error);
    return res.status(500).json({ error: error.message });
  }
}    