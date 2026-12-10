const admin = require("firebase-admin");

admin.initializeApp();

const db = admin.firestore();

async function syncClassStudents(schoolId) {
  const studentsSnap = await db
    .collection("schools")
    .doc(schoolId)
    .collection("students")
    .get();

  const batch = db.batch();
  let count = 0;

  studentsSnap.forEach((doc) => {
    const data = doc.data();

    const studentInternalUid =
      data.studentInternalUid || data.internalUid || doc.id;

    const joinedClasses = Array.isArray(data.joinedClasses)
      ? data.joinedClasses
      : [];

    for (const c of joinedClasses) {
      const classId = c.classId;
      if (!classId) continue;

      const ref = db
        .collection("schools")
        .doc(schoolId)
        .collection("classes")
        .doc(classId)
        .collection("students")
        .doc(studentInternalUid);

      batch.set(
        ref,
        {
          ...data,
          studentInternalUid,
          syncedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      count++;
    }
  });

  await batch.commit();
  console.log(`✅ synced ${count} class-student docs`);
}

syncClassStudents("tokai-minami")
  .then(() => process.exit())
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });