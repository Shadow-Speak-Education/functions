"use strict";

const { onRequest } = require("firebase-functions/v2/https");
const admin = require("firebase-admin");

const db = admin.firestore();

exports.createReviewAccount = onRequest(
  {
    region: "asia-northeast1",
    timeoutSeconds: 60,
    memory: "256MiB",
  },
  async (req, res) => {
    try {
      const secret = req.query.secret || req.body?.secret;

      if (secret !== "shadow-speak-review-2026-ios-only") {
        return res.status(403).json({
          ok: false,
          message: "Forbidden",
        });
      }

      const now = admin.firestore.FieldValue.serverTimestamp();

      const schoolId = "review-school";
      const schoolCode = "review-school";
      const schoolName = "Review School";

      const teacherId = "reviewteacher";
      const teacherPassword = "teacher";

      const classId = "review-class";
      const className = "Review Class";

      const schoolRef = db.collection("schools").doc(schoolId);
      const teacherRef = schoolRef.collection("teachers").doc(teacherId);
      const classRef = schoolRef.collection("classes").doc(classId);

      const batch = db.batch();

      // 学校
      batch.set(
        schoolRef,
        {
          schoolCode,
          schoolName,
          year: "2026",
          updatedAt: now,
          createdAt: now,
        },
        { merge: true }
      );

      // 先生アカウント
      batch.set(
        teacherRef,
        {
          teacherId,
          password: teacherPassword,
          name: "Review Teacher",
          kana: "",
          isAdmin: true,
          status: "active",
          deletedAt: null,
          stoppedAt: null,
          createdAt: now,
          updatedAt: now,
        },
        { merge: true }
      );

      // 最低限のクラス
      batch.set(
        classRef,
        {
          className,
          name: className,
          grade: "Review",
          createdAt: now,
          updatedAt: now,
        },
        { merge: true }
      );

      await batch.commit();

      return res.status(200).json({
        ok: true,
        message: "Review school and teacher account created.",
        teacherLogin: {
          schoolId: schoolCode,
          teacherId,
          password: teacherPassword,
        },
        createdPaths: [
          `schools/${schoolId}`,
          `schools/${schoolId}/teachers/${teacherId}`,
          `schools/${schoolId}/classes/${classId}`,
        ],
      });
    } catch (error) {
      console.error("createReviewAccount error:", error);
      return res.status(500).json({
        ok: false,
        message: error.message || String(error),
      });
    }
  }
);