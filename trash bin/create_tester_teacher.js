const admin = require("firebase-admin");

admin.initializeApp();

const db = admin.firestore();

const SCHOOL_ID = "tester";
const TEACHER_ID = "test_teacher";

async function main() {
  const teacherRef = db
    .collection("schools")
    .doc(SCHOOL_ID)
    .collection("teachers")
    .doc(TEACHER_ID);

  await teacherRef.set(
    {
      name: "テスト教員",
      loginId: "test_teacher",
      password: "check",
      role: "teacher",
      active: true,
      schoolId: SCHOOL_ID,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    },
    { merge: true }
  );

  console.log("作成完了:");
  console.log(`schools/${SCHOOL_ID}/teachers/${TEACHER_ID}`);
  console.log("ログインID: test_teacher");
  console.log("パスワード: check");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});