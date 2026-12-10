const admin = require("firebase-admin");

// 初期化
if (!admin.apps.length) {
  admin.initializeApp();
}

const db = admin.firestore();

// ===== 設定ここだけ =====
const SOURCE_COLLECTION = "materials"; // 元データ
const TARGET_SCHOOL_ID = "tokai-minami"; // 今日使う学校

const TARGET_CLASS_IDS = [
  "ess", // ←クラスID入れる（複数OK）
];

const PREFIXES = ["Level_4_", "Level_5_", "Level_6_"];
// =======================

async function main() {
  const sourceSnap = await db.collection(SOURCE_COLLECTION).get();

  const targets = sourceSnap.docs.filter((doc) =>
    PREFIXES.some((prefix) => doc.id.startsWith(prefix))
  );

  console.log(`対象件数: ${targets.length}`);

  if (targets.length === 0) {
    console.log("❌ 対象教材が見つかりませんでした");
    return;
  }

  let batch = db.batch();
  let opCount = 0;

  for (const doc of targets) {
    const data = doc.data();

    const copyData = {
      ...data,
      visible: true,
      copiedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    // ① 学校 materials にコピー
    const schoolRef = db
      .collection("schools")
      .doc(TARGET_SCHOOL_ID)
      .collection("materials")
      .doc(doc.id);

    batch.set(schoolRef, copyData, { merge: true });
    opCount++;

    console.log(`📦 学校に追加: ${doc.id}`);

    // ② 各クラスにもコピー
    for (const classId of TARGET_CLASS_IDS) {
      const classRef = db
        .collection("schools")
        .doc(TARGET_SCHOOL_ID)
        .collection("classes")
        .doc(classId)
        .collection("materials")
        .doc(doc.id);

      batch.set(classRef, copyData, { merge: true });
      opCount++;

      console.log(`👨‍🎓 クラス(${classId})に追加: ${doc.id}`);
    }

    // Firestore batch上限対策
    if (opCount >= 450) {
      await batch.commit();
      console.log("🚀 途中コミット");
      batch = db.batch();
      opCount = 0;
    }
  }

  if (opCount > 0) {
    await batch.commit();
  }

  console.log("✅ Level4〜6教材のコピー完了");
}

main().catch((e) => {
  console.error("❌ エラー", e);
  process.exit(1);
});