"use strict";

const admin = require("firebase-admin");

admin.initializeApp({
  projectId: "shadow-speak-school",
});

const db = admin.firestore();

const SCHOOL_ID = "review-school";
const CLASS_ID = "review-class";

async function main() {
  const srcSnap = await db.collection("materials").get();

  console.log(`コピー元 materials 全体: ${srcSnap.size}件`);

  if (srcSnap.empty) {
    console.log("materials が空です。");
    return;
  }

  let batch = db.batch();
  let writeCount = 0;
  let materialCount = 0;

  for (const doc of srcSnap.docs) {
    const data = doc.data();

    const commonData = {
      ...data,
      id: data.id || doc.id,
      type: data.type || "Official",
      sourceType: "Official",
      visible: true,
      isVisible: true,
      copiedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    // 1. 学校直下 materials
    const schoolMaterialRef = db
      .collection("schools")
      .doc(SCHOOL_ID)
      .collection("materials")
      .doc(doc.id);

    batch.set(schoolMaterialRef, commonData, { merge: true });
    writeCount++;

    // 2. クラス配下 materials
    const classMaterialRef = db
      .collection("schools")
      .doc(SCHOOL_ID)
      .collection("classes")
      .doc(CLASS_ID)
      .collection("materials")
      .doc(doc.id);

    batch.set(
      classMaterialRef,
      {
        ...commonData,
        visible: true,
        isVisible: true,
      },
      { merge: true }
    );
    writeCount++;

    materialCount++;

    // Firestore batch上限500なので余裕を見て400書き込みごとにcommit
    if (writeCount >= 400) {
      await batch.commit();
      console.log(`${materialCount}教材コピー済み`);
      batch = db.batch();
      writeCount = 0;
    }
  }

  if (writeCount > 0) {
    await batch.commit();
  }

  console.log(`完了: 全レベル ${materialCount}件を review-school にコピーしました`);
  console.log(`コピー先1: schools/${SCHOOL_ID}/materials`);
  console.log(`コピー先2: schools/${SCHOOL_ID}/classes/${CLASS_ID}/materials`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});