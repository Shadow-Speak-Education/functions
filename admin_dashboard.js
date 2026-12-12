"use strict";

const CACHE_TTL_MS = 10 * 60 * 1000;
const PERIOD_DAYS = [1, 7, 30];
const ADMIN_ROLES = new Set(["admin", "superAdmin"]);

class AdminDashboardError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "AdminDashboardError";
    this.code = code;
  }
}

function dateKeyInTokyo(value) {
  const date = value instanceof Date ? value : new Date(value);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const read = (type) => parts.find((part) => part.type === type)?.value;
  return `${read("year")}-${read("month")}-${read("day")}`;
}

function recentDateKeys(now, days) {
  const keys = [];
  for (let offset = 0; offset < days; offset += 1) {
    keys.push(dateKeyInTokyo(new Date(now.getTime() - offset * 86400000)));
  }
  return keys;
}

function timestampMillis(value) {
  if (value == null) return null;
  if (typeof value.toMillis === "function") return value.toMillis();
  if (typeof value.toDate === "function") return value.toDate().getTime();
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function schoolIdFromPath(path) {
  const parts = String(path || "").split("/");
  return parts[0] === "schools" && parts.length > 1 ? parts[1] : "";
}

function studentKeyFromPath(path) {
  const parts = String(path || "").split("/");
  const index = parts.lastIndexOf("students");
  if (index < 0 || !parts[index + 1]) return "";
  return `${schoolIdFromPath(path)}/${parts[index + 1]}`;
}

function personKey(doc, kind) {
  const schoolId = schoolIdFromPath(doc.path);
  const stableId = doc.data[`${kind}Id`] || doc.data.loginId || doc.id;
  return `${schoolId}/${stableId}`;
}

function dedupePeople(docs, kind) {
  const unique = new Map();
  for (const doc of docs) {
    const key = personKey(doc, kind);
    const previous = unique.get(key);
    if (!previous) {
      unique.set(key, doc);
      continue;
    }
    unique.set(key, {
      ...previous,
      data: {
        ...previous.data,
        ...doc.data,
        dailyStatsByDate: {
          ...(previous.data.dailyStatsByDate || {}),
          ...(doc.data.dailyStatsByDate || {}),
        },
      },
    });
  }
  return [...unique.values()];
}

function isIncludedSchool(data) {
  const status = String(data.status || "").toLowerCase();
  const contractStatus = String(data.contractStatus || "").toLowerCase();
  return data.deletedAt == null &&
    status !== "deleted" && status !== "inactive" &&
    contractStatus !== "deleted" && contractStatus !== "inactive" &&
    data.isDemoData !== true && data.demoAvailable !== true;
}

function isIncludedPerson(data) {
  const status = String(data.status || "").toLowerCase();
  return data.deletedAt == null && status !== "deleted" && status !== "inactive" &&
    data.active !== false && data.isDemoData !== true;
}

function featureFlags(data) {
  const flags = { listening: false, vocabulary: false, speaking: false, writing: false };
  const visit = (value, prefix = "") => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    for (const [key, child] of Object.entries(value)) {
      const name = `${prefix}.${key}`.toLowerCase();
      const used = child === true || (typeof child === "number" && child > 0) ||
        (typeof child === "string" && child.trim() !== "");
      if (used) {
        if (name.includes("listen")) flags.listening = true;
        if (name.includes("vocab") || name.includes("wordtest")) flags.vocabulary = true;
        if (name.includes("speak") || name.includes("record") || name.includes("overlap") || name.includes("shadow")) flags.speaking = true;
        if (name.includes("writing")) flags.writing = true;
      }
      if (child && typeof child === "object") visit(child, name);
    }
  };
  visit(data);
  return flags;
}

function numeric(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function usageStudentKey(doc) {
  return String(doc.data.studentInternalUid || doc.data.internalUid || doc.data.studentId || doc.id);
}

function aggregateSchoolUsage({ studentDocs, writingSubmissionDocs = [], classes, now = new Date() }) {
  const days = recentDateKeys(now, 30);
  const today = days[0];
  const days7 = new Set(days.slice(0, 7));
  const previous7 = new Set(days.slice(7, 14));
  const days30 = new Set(days);
  const students = new Map();
  const classActive = new Map(classes.map((row) => [row.classId, new Set()]));

  const ensureUsage = (key) => {
    let usage = students.get(key);
    if (!usage) {
      usage = {
        opened: new Set(), practiced: new Set(),
        listening: new Set(), vocabulary: new Set(), recording: new Set(), writing: new Set(),
        countsByDate: new Map(),
      };
      students.set(key, usage);
    }
    return usage;
  };

  for (const doc of studentDocs) {
    const key = usageStudentKey(doc);
    if (!key) continue;
    const usage = ensureUsage(key);
    const stats = doc.data.dailyStatsByDate;
    if (!stats || typeof stats !== "object" || Array.isArray(stats)) continue;
    for (const [dateKey, raw] of Object.entries(stats)) {
      if (!days30.has(dateKey) || !raw || typeof raw !== "object") continue;
      usage.opened.add(dateKey);
      const listening = numeric(raw.listeningCount);
      const vocabulary = numeric(raw.vocabTestCount);
      const recording = numeric(raw.recordingCount);
      const writing = numeric(raw.writingCount);
      const other = numeric(raw.otherCount);
      const previousCounts = usage.countsByDate.get(dateKey) || {
        listening: 0, vocabulary: 0, speaking: 0,
      };
      // 同じ生徒が複数クラスに複製されることがあるため、同日・同機能は
      // 合算せず最大値を採用し、ミラーされた記録の二重計上を防ぐ。
      usage.countsByDate.set(dateKey, {
        listening: Math.max(previousCounts.listening, listening),
        vocabulary: Math.max(previousCounts.vocabulary, vocabulary),
        speaking: Math.max(previousCounts.speaking, recording),
      });
      if (listening + vocabulary + recording + writing + other > 0) usage.practiced.add(dateKey);
      if (listening > 0) usage.listening.add(dateKey);
      if (vocabulary > 0) usage.vocabulary.add(dateKey);
      if (recording > 0) usage.recording.add(dateKey);
      if (writing > 0) usage.writing.add(dateKey);
      if (days7.has(dateKey) && doc.classId) {
        if (!classActive.has(doc.classId)) classActive.set(doc.classId, new Set());
        classActive.get(doc.classId).add(key);
      }
    }
  }

  const writingSubmissionsByDate = new Map();
  for (const doc of writingSubmissionDocs) {
    const millis = timestampMillis(doc.data.submittedAt || doc.data.createdAt);
    if (millis == null) continue;
    const dateKey = dateKeyInTokyo(new Date(millis));
    if (!days30.has(dateKey)) continue;
    const studentKey = String(doc.data.studentId || doc.data.studentInternalUid || doc.data.internalUid || doc.id || "");
    if (studentKey) {
      const usage = ensureUsage(studentKey);
      usage.writing.add(dateKey);
      usage.practiced.add(dateKey);
      if (days7.has(dateKey) && doc.classId) {
        if (!classActive.has(doc.classId)) classActive.set(doc.classId, new Set());
        classActive.get(doc.classId).add(studentKey);
      }
    }
    writingSubmissionsByDate.set(dateKey, (writingSubmissionsByDate.get(dateKey) || 0) + 1);
  }

  const values = [...students.values()];
  const overlaps = (set, period) => [...set].some((key) => period.has(key));
  const count = (field, period) => values.filter((row) => overlaps(row[field], period)).length;
  const active = {
    today: values.filter((row) => row.opened.has(today)).length,
    days7: count("opened", days7),
    days30: count("opened", days30),
  };
  const practiced = {
    today: values.filter((row) => row.practiced.has(today)).length,
    days7: count("practiced", days7),
    days30: count("practiced", days30),
  };
  const features = {};
  const featureTotals = {};
  for (const [label, period] of [["today", new Set([today])], ["days7", days7], ["days30", days30]]) {
    features[label] = {
      listening: count("listening", period),
      vocabulary: count("vocabulary", period),
      speaking: count("recording", period),
      writing: count("writing", period),
    };
    featureTotals[label] = values.reduce((total, row) => {
      for (const [dateKey, counts] of row.countsByDate.entries()) {
        if (!period.has(dateKey)) continue;
        total.listening += counts.listening;
        total.vocabulary += counts.vocabulary;
        total.speaking += counts.speaking;
      }
      return total;
    }, { listening: 0, vocabulary: 0, speaking: 0, writing: 0 });
    featureTotals[label].writing = [...writingSubmissionsByDate.entries()]
      .filter(([dateKey]) => period.has(dateKey))
      .reduce((sum, [, submissionCount]) => sum + submissionCount, 0);
  }
  const dailyUsage = days.map((date) => ({
    date,
    opened: values.filter((row) => row.opened.has(date)).length,
    practiced: values.filter((row) => row.practiced.has(date)).length,
  }));
  const lastUsedDate = dailyUsage.find((row) => row.opened > 0)?.date || null;
  const classUsage = classes.map((row) => ({
    classId: row.classId,
    className: row.className,
    active7: classActive.get(row.classId)?.size || 0,
  })).sort((a, b) => b.active7 - a.active7 || a.className.localeCompare(b.className, "ja"));
  return {
    active, practiced, features, featureTotals, dailyUsage, classUsage, lastUsedDate,
    previous7Active: count("opened", previous7),
  };
}

function classifySchoolUsage({ studentCount, active7, active30, previous7Active }) {
  if (studentCount < 20) return { code: "pre_launch", label: "導入前" };
  const rate7 = studentCount > 0 ? active7 / studentCount : 0;
  const slowed = active30 > 0 && previous7Active >= 5 &&
    active7 <= Math.floor(previous7Active * 0.5) && previous7Active - active7 >= 5;
  if (slowed) return { code: "slowing", label: "失速" };
  if (rate7 >= 0.5) return { code: "established", label: "定着" };
  return { code: "monitoring", label: "利用中" };
}

function normalizeDoc(doc) {
  return {
    id: doc.id,
    path: doc.ref?.path || doc.path || "",
    data: typeof doc.data === "function" ? doc.data() : (doc.data || {}),
  };
}

function buildDashboardSummary({
  schools,
  teachers = [],
  students = [],
  dailyStats,
  passwordResetAudits,
  schoolCounts = null,
  newStudentCounts = null,
  usageBySchool = null,
  now = new Date(),
}) {
  const includedSchools = schools.filter((doc) => isIncludedSchool(doc.data));
  const schoolIds = new Set(includedSchools.map((doc) => doc.id));
  const schoolRows = new Map(includedSchools.map((doc) => [doc.id, {
    schoolId: doc.id,
    schoolName: String(doc.data.schoolName || doc.data.displayName || doc.id),
    contractStatus: String(doc.data.contractStatus || doc.data.status || "未設定"),
    teacherCount: 0,
    studentCount: 0,
    activeStudents: { today: 0, days7: 0, days30: 0 },
    lastUsedDate: null,
  }]));

  const includedTeachers = dedupePeople(
    teachers.filter((doc) => schoolIds.has(schoolIdFromPath(doc.path)) && isIncludedPerson(doc.data)),
    "teacher",
  );
  const includedStudents = dedupePeople(
    students.filter((doc) => schoolIds.has(schoolIdFromPath(doc.path)) && isIncludedPerson(doc.data)),
    "student",
  );
  for (const doc of includedTeachers) schoolRows.get(schoolIdFromPath(doc.path)).teacherCount += 1;
  for (const doc of includedStudents) schoolRows.get(schoolIdFromPath(doc.path)).studentCount += 1;
  if (schoolCounts) {
    for (const [schoolId, counts] of schoolCounts.entries()) {
      const row = schoolRows.get(schoolId);
      if (!row) continue;
      row.teacherCount = counts.teachers || 0;
      row.studentCount = counts.students || 0;
    }
  }

  if (usageBySchool) {
    for (const [schoolId, usage] of usageBySchool.entries()) {
      const row = schoolRows.get(schoolId);
      if (!row) continue;
      row.activeStudents = usage.active;
      row.practicedStudents = usage.practiced;
      row.features = Object.fromEntries(Object.keys(usage.features).map((period) => [period, {
        ...usage.features[period],
        listeningCount: usage.featureTotals[period].listening,
        vocabularyCount: usage.featureTotals[period].vocabulary,
        speakingCount: usage.featureTotals[period].speaking,
        writingCount: usage.featureTotals[period].writing,
      }]));
      row.dailyUsage = usage.dailyUsage;
      row.classes = usage.classUsage;
      row.previous7Active = usage.previous7Active;
      row.lastUsedDate = usage.lastUsedDate;
      row.usageRate7 = row.studentCount > 0 ? Math.round((usage.active.days7 / row.studentCount) * 100) : null;
      const status = classifySchoolUsage({
        studentCount: row.studentCount,
        active7: usage.active.days7,
        active30: usage.active.days30,
        previous7Active: usage.previous7Active,
      });
      row.usageStatus = status.code;
      row.usageStatusLabel = status.label;
    }
  }

  const keysByDays = new Map(PERIOD_DAYS.map((days) => [days, new Set(recentDateKeys(now, days))]));
  const activeByDays = new Map(PERIOD_DAYS.map((days) => [days, new Map()]));
  const featureByDays = new Map(PERIOD_DAYS.map((days) => [days, {
    listening: new Set(), vocabulary: new Set(), speaking: new Set(), writing: new Set(),
  }]));

  const recordUsage = (schoolId, studentKey, dateKey, data) => {
    if (!schoolIds.has(schoolId) || !studentKey || !dateKey) return;
    const row = schoolRows.get(schoolId);
    if (!row.lastUsedDate || dateKey > row.lastUsedDate) row.lastUsedDate = dateKey;
    const flags = featureFlags(data);
    for (const days of PERIOD_DAYS) {
      if (!keysByDays.get(days).has(dateKey)) continue;
      if (!activeByDays.get(days).has(schoolId)) activeByDays.get(days).set(schoolId, new Set());
      activeByDays.get(days).get(schoolId).add(studentKey);
      for (const [feature, used] of Object.entries(flags)) {
        if (used) featureByDays.get(days)[feature].add(studentKey);
      }
    }
  };

  for (const doc of (dailyStats || [])) {
    const schoolId = schoolIdFromPath(doc.path);
    const studentKey = studentKeyFromPath(doc.path);
    const dateKey = /^\d{4}-\d{2}-\d{2}$/.test(doc.id) ? doc.id :
      String(doc.data.dateKey || doc.data.date || "").slice(0, 10);
    recordUsage(schoolId, studentKey, dateKey, doc.data);
  }
  for (const doc of usageBySchool ? [] : includedStudents) {
    const byDate = doc.data.dailyStatsByDate;
    if (!byDate || typeof byDate !== "object") continue;
    for (const [dateKey, data] of Object.entries(byDate)) {
      recordUsage(schoolIdFromPath(doc.path), studentKeyFromPath(doc.path), dateKey, data || {});
    }
  }

  for (const row of schoolRows.values()) {
    if (usageBySchool) continue;
    row.activeStudents.today = activeByDays.get(1).get(row.schoolId)?.size || 0;
    row.activeStudents.days7 = activeByDays.get(7).get(row.schoolId)?.size || 0;
    row.activeStudents.days30 = activeByDays.get(30).get(row.schoolId)?.size || 0;
  }

  const newStudents = newStudentCounts || {};
  if (!newStudentCounts) {
    for (const days of PERIOD_DAYS) {
      const threshold = now.getTime() - days * 86400000;
      newStudents[days === 1 ? "today" : `days${days}`] = includedStudents.filter((doc) => {
        const millis = timestampMillis(doc.data.createdAt);
        return millis != null && millis >= threshold && millis <= now.getTime();
      }).length;
    }
  }
  const resetCount = passwordResetAudits.filter((doc) => {
    const millis = timestampMillis(doc.data.createdAt || doc.data.updatedAt || doc.data.timestamp);
    return millis != null && millis >= now.getTime() - 7 * 86400000 && millis <= now.getTime();
  }).length;

  const features = {};
  for (const days of PERIOD_DAYS) {
    const label = days === 1 ? "today" : `days${days}`;
    features[label] = usageBySchool
      ? [...schoolRows.values()].reduce((total, row) => {
        const current = row.features?.[label] || {};
        for (const name of [
          "listening", "vocabulary", "speaking", "writing",
          "listeningCount", "vocabularyCount", "speakingCount", "writingCount",
        ]) {
          total[name] += Number(current[name] || 0);
        }
        return total;
      }, {
        listening: 0, vocabulary: 0, speaking: 0, writing: 0,
        listeningCount: 0, vocabularyCount: 0, speakingCount: 0, writingCount: 0,
      })
      : Object.fromEntries(Object.entries(featureByDays.get(days)).map(([name, set]) => [name, set.size]));
  }
  const schoolsOutput = [...schoolRows.values()].sort((a, b) => a.schoolName.localeCompare(b.schoolName, "ja"));
  const attentionSchools = schoolsOutput
    .filter((row) => row.usageStatus === "slowing" || (row.studentCount >= 20 && row.activeStudents.days7 === 0))
    .sort((a, b) => Number(b.usageStatus === "slowing") - Number(a.usageStatus === "slowing"))
    .map((row) => ({
      schoolId: row.schoolId,
      schoolName: row.schoolName,
      reason: row.usageStatus === "slowing" ? "直近7日の利用が大きく減少" : "7日間利用なし",
    }))
    .slice(0, 8);

  return {
    generatedAt: now.toISOString(),
    timezone: "Asia/Tokyo",
    counts: {
      schools: includedSchools.length,
      teachers: schoolCounts ? [...schoolRows.values()].reduce((sum, row) => sum + row.teacherCount, 0) : includedTeachers.length,
      students: schoolCounts ? [...schoolRows.values()].reduce((sum, row) => sum + row.studentCount, 0) : includedStudents.length,
      newStudents,
      activeStudents: {
        today: usageBySchool ? schoolsOutput.reduce((sum, row) => sum + row.activeStudents.today, 0) : new Set([...activeByDays.get(1).values()].flatMap((set) => [...set])).size,
        days7: usageBySchool ? schoolsOutput.reduce((sum, row) => sum + row.activeStudents.days7, 0) : new Set([...activeByDays.get(7).values()].flatMap((set) => [...set])).size,
        days30: usageBySchool ? schoolsOutput.reduce((sum, row) => sum + row.activeStudents.days30, 0) : new Set([...activeByDays.get(30).values()].flatMap((set) => [...set])).size,
      },
      practicedStudents: usageBySchool ? {
        today: schoolsOutput.reduce((sum, row) => sum + row.practicedStudents.today, 0),
        days7: schoolsOutput.reduce((sum, row) => sum + row.practicedStudents.days7, 0),
        days30: schoolsOutput.reduce((sum, row) => sum + row.practicedStudents.days30, 0),
      } : { today: 0, days7: 0, days30: 0 },
      passwordResets7Days: resetCount,
      // Keep the old key during the Admin UI transition. Its value is now the
      // bounded seven-day count; remove it after all clients read the new key.
      passwordResets30Days: resetCount,
    },
    features,
    attentionSchools,
    schools: schoolsOutput,
    definitions: {
      activeStudents: "dailyStatsByDateがある生徒をUIDで重複除去した、期間内に開いた人数",
      practicedStudents: "Listening・単語・録音・Writing・その他の回数が1回以上ある人数",
      featureCounts: "Listening・単語・録音はdailyStatsByDateの回数合計。Writingは全校のwritingPerformanceTests/submissions提出数",
      newStudents: "schools/{id}/students直下でcreatedAtが期間内の生徒数",
      loginHistory: "未計測（認証ログを保存していないため）",
      aiCost: "未計測",
    },
  };
}

async function assertDashboardAdmin({ db, authUid }) {
  if (!authUid) throw new AdminDashboardError("unauthenticated", "ログインが必要です。");
  const snapshot = await db.collection("admins").doc(authUid).get();
  const data = snapshot.exists ? snapshot.data() : null;
  if (!data || data.active !== true || !ADMIN_ROLES.has(String(data.role || ""))) {
    throw new AdminDashboardError("permission-denied", "管理者権限がありません。");
  }
  return { uid: authUid, role: data.role };
}

async function loadSchoolsPaginated(db, pageSize = 200) {
  const rows = [];
  let cursor = null;
  while (true) {
    let query = db.collection("schools").orderBy("__name__").limit(pageSize);
    if (cursor) query = query.startAfter(cursor);
    const snapshot = await query.get();
    rows.push(...snapshot.docs.map(normalizeDoc));
    if (snapshot.size < pageSize) return rows;
    cursor = snapshot.docs[snapshot.docs.length - 1];
  }
}

async function loadRecentCollectionGroup(db, name, field, start, end) {
  const snapshot = await db.collectionGroup(name)
    .where(field, ">=", start)
    .where(field, "<=", end)
    .get();
  return snapshot.docs.map(normalizeDoc);
}

async function countQuery(query) {
  const snapshot = await query.count().get();
  return Number(snapshot.data().count || 0);
}

async function loadSchoolCounts(db, schools, now) {
  const counts = new Map();
  const totals = { today: 0, days7: 0, days30: 0 };
  const batchSize = 10;
  for (let index = 0; index < schools.length; index += batchSize) {
    const batch = schools.slice(index, index + batchSize);
    await Promise.all(batch.map(async (school) => {
      const schoolRef = db.collection("schools").doc(school.id);
      const students = schoolRef.collection("students");
      const thresholds = PERIOD_DAYS.map((days) => new Date(now.getTime() - days * 86400000));
      const [teacherCount, studentCount, ...recentCounts] = await Promise.all([
        countQuery(schoolRef.collection("teachers")),
        countQuery(students),
        ...thresholds.map((threshold) => countQuery(
          students.where("createdAt", ">=", threshold).where("createdAt", "<=", now),
        )),
      ]);
      counts.set(school.id, { teachers: teacherCount, students: studentCount });
      totals.today += recentCounts[0];
      totals.days7 += recentCounts[1];
      totals.days30 += recentCounts[2];
    }));
  }
  return { counts, newStudents: totals };
}

async function loadSchoolUsage(db, schools, now) {
  const usageBySchool = new Map();
  const since = new Date(now.getTime() - 31 * 86400000);
  const batchSize = 4;
  for (let index = 0; index < schools.length; index += batchSize) {
    await Promise.all(schools.slice(index, index + batchSize).map(async (school) => {
      const schoolRef = db.collection("schools").doc(school.id);
      const classSnapshot = await schoolRef.collection("classes").get();
      const classes = classSnapshot.docs.map((doc) => ({
        classId: doc.id,
        className: String(doc.get("className") || doc.get("name") || doc.id),
      }));
      const studentDocs = [];
      const writingSubmissionDocs = [];
      for (let classIndex = 0; classIndex < classSnapshot.docs.length; classIndex += 6) {
        const classBatch = classSnapshot.docs.slice(classIndex, classIndex + 6);
        const classResults = await Promise.all(classBatch.map(async (classDoc) => {
          const [studentSnapshot, testSnapshot] = await Promise.all([
            classDoc.ref.collection("students").where("lastPracticedAt", ">=", since).get(),
            classDoc.ref.collection("writingPerformanceTests").get(),
          ]);
          const submissionSnapshots = await Promise.all(testSnapshot.docs.map((testDoc) => testDoc.ref
            .collection("submissions")
            .where("submittedAt", ">=", since)
            .where("submittedAt", "<=", now)
            .get()));
          return { studentSnapshot, submissionSnapshots };
        }));
        classResults.forEach((result, offset) => {
          const classDoc = classBatch[offset];
          for (const student of result.studentSnapshot.docs) {
            studentDocs.push({
              ...normalizeDoc(student),
              classId: classDoc.id,
            });
          }
          for (const submissionSnapshot of result.submissionSnapshots) {
            writingSubmissionDocs.push(...submissionSnapshot.docs.map((submission) => ({
              ...normalizeDoc(submission),
              classId: classDoc.id,
            })));
          }
        });
      }
      usageBySchool.set(school.id, aggregateSchoolUsage({
        studentDocs, writingSubmissionDocs, classes, now,
      }));
    }));
  }
  return usageBySchool;
}

function removeUndefinedDeep(value) {
  if (Array.isArray(value)) return value.map(removeUndefinedDeep).filter((item) => item !== undefined);
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([, child]) => child !== undefined)
    .map(([key, child]) => [key, removeUndefinedDeep(child)]));
}

async function getAdminDashboardSummaryHandler({ db, admin, authUid, forceRefresh = false, now = new Date() }) {
  await assertDashboardAdmin({ db, authUid });
  const cacheRef = db.collection("adminStats").doc("dashboardCache");
  if (!forceRefresh) {
    const cached = await cacheRef.get();
    const data = cached.exists ? cached.data() : null;
    const expiresAt = timestampMillis(data?.expiresAt);
    if (data?.summary && expiresAt != null && expiresAt > now.getTime()) {
      return { ...data.summary, cached: true };
    }
  }
  const schools = (await loadSchoolsPaginated(db)).filter((doc) => isIncludedSchool(doc.data));
  const resetStart = new Date(now.getTime() - 7 * 86400000);
  const [{ counts: schoolCounts, newStudents }, usageBySchool, passwordResetAudits] = await Promise.all([
    loadSchoolCounts(db, schools, now),
    loadSchoolUsage(db, schools, now),
    loadRecentCollectionGroup(db, "passwordResetAudit", "createdAt", resetStart, now),
  ]);
  const summary = removeUndefinedDeep(buildDashboardSummary({
    schools,
    dailyStats: [],
    passwordResetAudits,
    schoolCounts,
    newStudentCounts: newStudents,
    usageBySchool,
    now,
  }));
  await cacheRef.set({
    summary,
    generatedAt: admin.firestore.FieldValue.serverTimestamp(),
    expiresAt: admin.firestore.Timestamp.fromMillis(now.getTime() + CACHE_TTL_MS),
  });
  return { ...summary, cached: false };
}

module.exports = {
  CACHE_TTL_MS,
  AdminDashboardError,
  assertDashboardAdmin,
  aggregateSchoolUsage,
  buildDashboardSummary,
  classifySchoolUsage,
  dateKeyInTokyo,
  featureFlags,
  getAdminDashboardSummaryHandler,
  isIncludedSchool,
  loadRecentCollectionGroup,
  loadSchoolCounts,
  loadSchoolUsage,
  loadSchoolsPaginated,
  removeUndefinedDeep,
  recentDateKeys,
};
