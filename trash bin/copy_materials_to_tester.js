



q
^x
const admin = require("firebase-admin");

admin.initializeApp();

const db = admin.firestore();

const SCHOOL_ID = "tokai-minami";
const TARGET_LEVEL = 3;

async function main() {
  const srcSnap = await db
    .collection("materials")
    .where("level", "==", TARGET_LEVEL)
    .get();

  console.log(`コピー元 materials Level${TARGET_LEVEL}: ${srcSnap.size}件`);

  if (srcSnap.empty) {
    console.log("Level3教材が見つかりませんでした。level フィールドの型を確認してください。");
    return;
  }

  let batch = db.batch();
  let count = 0;

  for (const doc of srcSnap.docs) {
    const data = doc.data();

    const destRef = db
      .collection("schools")
      .doc(SCHOOL_ID)
      .collection("materials")
      .doc(doc.id);

    batch.set(
      destRef,
      {
        ...data,
        id: data.id || doc.id,
        level: TARGET_LEVEL,
        sourceType: "Official",
        visible: true,
        isVisible: true,
        copiedAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    count++;

    if (count % 400 === 0) {
      await batch.commit();
      console.log(`${count}件コピー済み`);
      batch = db.batch();
    }
  }

  if (count % 400 !== 0) {
    await batch.commit();
  }

  console.log(`完了: Level${TARGET_LEVEL}を ${count}件 schools/${SCHOOL_ID}/materials にコピーしました`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
