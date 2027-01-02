/**
 * 课程表数据源（协议 version=4 整表模式）
 *
 * 手机端一次下发完整学期（courses + settings + times + holidays），手环按
 * class_start_time 自行推算任意日期的教学周并按周次规则过滤 —— 翻到哪一天都有课。
 * 旧版按周分桶（v1/v2）与按日期直推（v3）路径已移除，见 sync.js 顶部说明。
 */

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

const SECTION_META = {
  morning: { key: 'morning', label: '上午课程' },
  afternoon: { key: 'afternoon', label: '下午课程' },
  evening: { key: 'evening', label: '晚上课程' }
}

const SECTION_ORDER = ['morning', 'afternoon', 'evening']

/**
 * 课前提醒提前量的缺省值（20 分钟）。
 *
 * 手机端 settings.pre_class_reminder_minutes 会覆盖它（源 App 的用户设置，
 * CourseRepository.getPreClassReminderMinutes() 的缺省值同样是 20）；
 * 只有对端没下发这个字段（老版本 APK）时才用这个固定值，见 preClassLeadMinutes。
 *
 * 这里原本写的是 15，与手机端缺省不一致：用户没动过手机设置时，新 APK 会下发
 * 20 盖掉它，看不出问题；但老 APK 不下发该字段，手环就退回 15 —— 同一个用户在
 * 两个版本上「快上课了」的时刻会差 5 分钟，且没有任何地方会提示这件事。
 */
const DEFAULT_PRE_CLASS_LEAD = 20

/**
 * 一周课程：key 为 0-6（周日-周六，即 JS Date.getDay() 原生值）。
 * v4 整表模式下课程统一放在 fullCourses（按 dayOfWeek 过滤），本表恒为空，
 * 仅为 buildHomeViewModel 等历史调用点保留空容器。
 * 每节课：{ id, name, location, teacher, startTime, endTime, periods, section }
 */
const weeklySchedule = {
  0: [],
  1: [],
  2: [],
  3: [],
  4: [],
  5: [],
  6: []
}

/** 是否已收到过手机端课表（用于区分「未连接」和「今日无课」） */
let hasSynced = false

/** 假期/调休条目（兼容 HolidayManager.Entry）；type 0=假期 1=调休 */
let holidays = []

function markSynced() {
  hasSynced = true
}

function hasSyncedSchedule() {
  return hasSynced
}

function setHolidays(list) {
  holidays = []
  if (!list || !list.length) return
  for (let i = 0; i < list.length; i++) {
    const h = list[i]
    if (!h || !h.start) continue
    const type = h.type === 1 ? 1 : 0
    holidays.push({
      start: h.start,
      end: h.end || h.start,
      name: h.name || '',
      type: type,
      /* 调休「上哪一天的课」的绝对日期（手机端唯一可信来源，见 HolidayManager.Entry.followDate）。
         解析成手表内部星期后复用同一条映射链路；空/坏值 → -1（未配置）。 */
      followDay: followDateToWatchDay(h.followDate),
      followWeek: h.followWeek == null ? -1 : parseInt(h.followWeek, 10),
      followWeekday: h.followWeekday == null ? -1 : parseInt(h.followWeekday, 10)
    })
  }
}

function getHolidays() {
  return holidays.slice()
}

function dateKey(date) {
  const y = date.getFullYear()
  const m = date.getMonth() + 1
  const d = date.getDate()
  return y + '-' + (m < 10 ? '0' + m : m) + '-' + (d < 10 ? '0' + d : d)
}

function findHolidayEntry(date, type) {
  if (!holidays.length) return null
  const key = dateKey(date)
  for (let i = 0; i < holidays.length; i++) {
    const h = holidays[i]
    if (type != null && h.type !== type) continue
    if (key >= h.start && key <= h.end) return h
  }
  return null
}

/** 手机 dayOfWeek(1=周一..7=周日；0 也按周日容错) → 手表 week key(0=周日..6=周六)，非法 -1 */
function phoneDayToWatchDay(phoneDay) {
  const d = parseInt(phoneDay, 10)
  if (isNaN(d)) return -1
  if (d === 0 || d === 7) return 0
  return d >= 1 && d <= 6 ? d : -1
}

/**
 * 调休目标绝对日期 'yyyy-MM-dd' → 手表内部 week key(0=周日..6=周六)，非法返回 -1。
 * 手机端 Entry.followDate 是唯一可信来源：周次是相对「课表学期开始时间」算的，
 * 同一对 (followWeek, followWeekday) 在不同课表下指向不同日期，只有绝对日期换课表不跟错。
 */
function followDateToWatchDay(followDate) {
  const text = String(followDate || '').trim()
  if (!text) return -1
  const d = parseYmd(text)
  if (!d) return -1
  return d.getDay()
}

/**
 * 调休条目的目标星期 → 手表内部 week key(0=周日..6=周六)。
 * 优先 followDate（绝对日期，与手机端一致）；仅在它缺失时回退老的
 * followWeekday（手机域 1-7，0 也按周日容错）—— 老数据迁移期才会用到。
 * 返回 -1 表示该条目没有可用映射（即未配置上哪一天的课）。
 */
function workSwapTargetDay(entry) {
  if (!entry) return -1
  if (entry.followDay != null && entry.followDay >= 0) return entry.followDay
  return phoneDayToWatchDay(entry.followWeekday)
}

/**
 * 找当天命中的调休(补班)条目。
 * 同一天可能命中多条（跨年归档、custom 覆盖），优先返回「配置了有效 followWeekday」的那条，
 * 都没有配置时退回第一条 —— 手机端同样是按优先级挑一条来用。
 */
function findWorkSwap(date) {
  if (!holidays.length) return null
  const key = dateKey(date)
  let first = null
  for (let i = 0; i < holidays.length; i++) {
    const h = holidays[i]
    if (h.type !== 1) continue
    if (key < h.start || key > h.end) continue
    if (!first) first = h
    if (workSwapTargetDay(h) >= 0) return h
  }
  return first
}

/**
 * 解析某天显示用的星期键，规则与手机端 CourseReminderHelper.resolveDaySchedule 对齐：
 *   1. 当天是假期 → -1（不排课。手机端 HolidayCourseExclusion 默认也是隐藏，
 *      仅在「假期末日例外」开启时才保留命中课程，该配置不会下发给手表）
 *   2. 调休且 followWeekday(手机域 1-7) 有效 → 改上映射星期的课
 *   3. 其余（含「补班但未配置 followWeekday」）→ 当天日历星期
 * 注意顺序：假期判定必须在调休映射之后覆盖，手机端也是先算候选课再用假期清空。
 */
function resolveDisplayDayKey(date) {
  const ov = overrideFor(date)
  if (ov) {
    if (ov.holiday) return -1
    // override.weekday 是手机端 ISO 域（1=周一..7=周日），转内部 0=周日..6=周六
    const wd = phoneDayToWatchDay(ov.weekday)
    return wd >= 0 ? wd : date.getDay()
  }
  const mapped = workSwapTargetDay(findWorkSwap(date))
  if (findHolidayEntry(date, 0)) return -1
  if (mapped >= 0) return mapped
  return date.getDay()
}

/**
 * 假期判定：直接查手机下发的 holidays 列表（v4 整表是学期权威数据）。
 * v4.1：该日被手机裁决过（overrides）时以手机答案为准 —— 手机端
 * HolidayCourseExclusion 的「末日例外」会让学生日在假期区间里恢复上课，
 * 手环按区间自己判会误显示「假期无课」。
 */
function isHolidayDate(date) {
  const ov = overrideFor(date)
  if (ov) return !!ov.holiday
  return findHolidayEntry(date, 0) != null
}

function holidayNameFor(date) {
  const ov = overrideFor(date)
  if (ov) return ov.holidayName || ''
  const h = findHolidayEntry(date, 0) || findHolidayEntry(date, 1)
  return h ? (h.name || '') : ''
}

/**
 * 是否是调休补班日（工作日被调过来上课的那天）。
 * 与 isHolidayDate 互斥：override 里 holiday 优先，只有 holiday 为假才看 workswap；
 * 没有 override 时退回 holiday 表里的 type=1（调休）条目。
 * 卡片右上角的「调」标识用它决定是否显示。
 */
function isWorkSwapDate(date) {
  const ov = overrideFor(date)
  if (ov) return !ov.holiday && !!ov.workswap
  return findHolidayEntry(date, 1) != null
}

/* ---------------------------------------------------------------------------
 * 整表模式（协议 version=4）：手机一次推「整学期课程 + 学期设置 + 节次时间」，
 * 手环自己算周次
 * ---------------------------------------------------------------------------
 * 字段与手机端 Course.kt / WatchPayload.buildFullJson 对齐：
 *   courses[]: { id, name, dayOfWeek(1=周一..7=周日), startSection, endSection,
 *                isCustomTime, customStartTime, customEndTime, startWeek, endWeek,
 *                weekType(0=全周 1=单周 2=双周), selectedWeeks[], location, teacher }
 *   settings:  { class_start_time:'YYYY/MM/DD', current_week, total_weeks,
 *                morning_sections, afternoon_sections, evening_sections }
 *   times:     { morning:{'1':'08:00-08:40',...}, afternoon:{...}, evening:{...} }
 *
 * 由手环按日期自己算教学周、自己按周次规则过滤，所以手环的「第几周」与手机
 * 永远一致，翻到任意一周都能正确显示。
 * 周次公式与手机端 CourseScheduleDateBounds.calendarWeekForDate 完全一致。
 * ------------------------------------------------------------------------- */

let fullCourses = []
let fullSettings = null
let fullSectionTimes = {}
/**
 * v4.1 逐日裁决覆盖表：key = 'YYYY-MM-DD'，value = 手机 override 条目。
 * 手机端对调休日/假期端点日直接下发它自己今日页的裁决结果（课程列表 + 假期标志 +
 * 教学周 + 显示星期 + 假期名）。命中即整日采用 —— 这些日子手环**不再**自行推算，
 * 从根上消除「调休日时间/节数不跟随手机」以及跟随周、节次剔除、按日作息三类偏差。
 * 未命中的日期维持 v4.0 原推算路径，行为逐字节不变。
 */
let dayOverrides = {}

/**
 * 手机端下发的特殊课程块（specialBlocks），归一化后缓存：
 *  { id, name, startTime:'HH:mm', endTime:'HH:mm', items:[{id,startDay,endDay,name}] }
 * items 用手机域星期（1=周一..7=周日）；一块在某日生效当且仅存在一条
 * items 覆盖该星期（与手机端 SpecialBlock.itemOn 一致）。
 */
let specialBlocks = []

/**
 * 手机端下发的考试日程（v4.4 起，exams）：手机把带考试信息的日程
 * （AgendaItem.exam != null）按日期直推过来：
 *  { id, date:'YYYY-MM-DD', name, startTime:'HH:mm', endTime:'HH:mm',
 *    location, seat, courseId, courseName }
 * courseId 是关联课表课程的 id：命中当天课程卡片时在该卡右上角挂「考」；
 * 没关联（或关联的课当天不在列表里）时考试本身独立成卡，同样挂「考」。
 */
let exams = []

/** 写入覆盖表（sync 应用 payload 与冷启动复原共用）。非法形态一律清空回退推算。 */
function setDayOverrides(list) {
  dayOverrides = {}
  if (!Array.isArray(list)) return
  for (let i = 0; i < list.length; i++) {
    const o = list[i]
    if (o && typeof o.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(o.date)) {
      dayOverrides[o.date] = o
    }
  }
}

/** 当天命中的 override；未启用整表模式时也必须能查到（缓存里带着 overrides） */
function overrideFor(date) {
  if (!dayOverrides) return null
  return dayOverrides[dateKey(date)] || null
}

/** 整表周次校准偏移（调休合并周等导致日历周与手机教学周的差），见 calibrateWeekOffset */
let weekOffset = 0

/** 目标日期所在周的周一 key（'YYYY-MM-DD'），仅用于周次标注比较 */
function mondayKey(date) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7))
  return dateKey(d)
}

/* 旧协议（v1/v2 周分桶、v3 按日期直推）的周归档与单双周推断已随协议移除；
   v4 整表自带完整周次规则，翻任意日期都由 weekForDate 推算，无需累积观测。 */

function isFullMode() {
  return !!(fullSettings || fullCourses.length)
}

function toInt(v, fallback) {
  const n = parseInt(v, 10)
  if (isNaN(n)) return fallback == null ? 0 : fallback
  return n
}

/** 'YYYY/MM/DD' 或 'YYYY-MM-DD' → 本地零点的 Date，非法返回 null */
function parseYmd(text) {
  const m = /^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})/.exec(String(text || ''))
  if (!m) return null
  const d = new Date(toInt(m[1]), toInt(m[2]) - 1, toInt(m[3]))
  return isNaN(d.getTime()) ? null : d
}

/**
 * 全局绝对节次号 → 'HH:mm-HH:mm'。
 * 上午 1..M，下午 M+1..M+A，晚上 M+A+1..M+A+E；times 里的编号是各时段「内部」编号。
 */
function buildSectionTimes(settings, times) {
  const src = times || {}
  const counts = [
    ['morning', settings.morning || Object.keys(src.morning || {}).length],
    ['afternoon', settings.afternoon || Object.keys(src.afternoon || {}).length],
    ['evening', settings.evening || Object.keys(src.evening || {}).length]
  ]
  const out = {}
  let base = 0
  for (let i = 0; i < counts.length; i++) {
    const name = counts[i][0]
    const count = counts[i][1] || 0
    const table = src[name] || {}
    for (let n = 1; n <= count; n++) {
      const v = table[String(n)] != null ? table[String(n)] : table[n]
      if (v != null && v !== '') out[base + n] = String(v)
    }
    base += count
  }
  return out
}

function normalizeFullSettings(raw) {
  const s = raw || {}
  return {
    semesterStart: parseYmd(s.class_start_time || s.classStartTime || s.start_date),
    currentWeek: toInt(
      s.current_week != null ? s.current_week : s.currentWeek != null ? s.currentWeek : s.teachingWeek,
      0
    ),
    totalWeeks: toInt(s.total_weeks != null ? s.total_weeks : s.totalWeeks, 0),
    morning: toInt(s.morning_sections != null ? s.morning_sections : s.morningSections, 0),
    afternoon: toInt(s.afternoon_sections != null ? s.afternoon_sections : s.afternoonSections, 0),
    evening: toInt(s.evening_sections != null ? s.evening_sections : s.eveningSections, 0),
    /* 手机端课前提醒的提前量（WatchPayload 下发 getPreClassReminderMinutes()，
       用户可调，默认 20）。缺字段/异常值回落到 DEFAULT_PRE_CLASS_LEAD。 */
    preClassLead: normalizePreClassLead(
      s.pre_class_reminder_minutes != null
        ? s.pre_class_reminder_minutes
        : s.preClassReminderMinutes
    ),
    /* 课前提醒总开关（手机端 CourseRepository.getPreClassReminder()，缺省 false）。
       这一项和提前量是两个独立设置：用户可以在手机上关掉提醒、却保留提前量。
       ⚠️ 缺字段时按「不限制」处理，而不是按手机的缺省 false —— 老 APK 压根不下发
       这个字段，若在此当成「关」，升级后所有老用户会突然失去手环上的课前提醒。
       协议 v4.2 起手机端总会下发，届时这个兼容分支自然不再触发。 */
    preClassOn: normalizeOptBool(
      s.pre_class_reminder != null ? s.pre_class_reminder : s.preClassReminder
    ),
    /* 提醒节次范围（手机 getPreClassReminderStartSection / EndSection）：
       start 为空时按 1（第一节），end 为 0 表示不限。两者都空 = 不限。 */
    preClassStartSection: normalizeSectionBound(
      s.pre_class_reminder_start_section != null
        ? s.pre_class_reminder_start_section
        : s.preClassReminderStartSection
    ),
    preClassEndSection: normalizeSectionBound(
      s.pre_class_reminder_end_section != null
        ? s.pre_class_reminder_end_section
        : s.preClassReminderEndSection
    )
  }
}

/**
 * 可缺省的布尔值：只有明确的 true/false 才采纳，其余（含缺字段）返回 null
 * 表示「对端没说」。与 false 区分开是为了让老协议保持现有行为。
 */
function normalizeOptBool(v) {
  if (v === true || v === false) return v
  if (v === 'true') return true
  if (v === 'false') return false
  if (v === 1) return true
  if (v === 0) return false
  return null
}

/** 节次边界：非负整数，其余返回 0（0 = 不限 / 缺省） */
function normalizeSectionBound(v) {
  const n = toInt(v, 0)
  return n > 0 ? n : 0
}

/** 课前提醒提前量（分钟）：合法区间 1-120，异常值一律回落到缺省值 */
function normalizePreClassLead(v) {
  const n = toInt(v, 0)
  if (n > 0 && n <= 120) return n
  return DEFAULT_PRE_CLASS_LEAD
}

/**
 * 「快上课了」的判定提前量。
 * 手机下发 settings.pre_class_reminder_minutes（源 App 的课前提醒设置）后跟随手机；
 * 没有该字段时用表端固定值（DEFAULT_PRE_CLASS_LEAD，20 分钟）。
 */
function preClassLeadMinutes() {
  return fullSettings && fullSettings.preClassLead > 0
    ? fullSettings.preClassLead
    : DEFAULT_PRE_CLASS_LEAD
}

/**
 * 课前提醒的总开关。对端没下发该字段（老 APK）时返回 true —— 保持升级前的行为，
 * 因为改动前手环压根不看这个字段，提醒一直是有效的。
 */
function preClassReminderOn() {
  if (!fullSettings) return true
  return fullSettings.preClassOn !== false
}

/**
 * 某门课是否落在提醒的节次范围内（对齐手机端 CourseTimeResolver.isInReminderSections）。
 *
 * 手机端的规则：start<=1 且 end<=0 时不限；否则把节次换算成时间窗，
 * 用「课程实际开始时间」判断 —— 这样自定义时间的课也能被排除。
 * 节次表缺失/时间非法时退回按 startSection 比较，宁可多提醒。
 *
 * @param c 课程对象，需带 startSection / startTime
 */
function inReminderSections(c) {
  const start = fullSettings && fullSettings.preClassStartSection > 0
    ? fullSettings.preClassStartSection
    : 1
  const end = fullSettings && fullSettings.preClassEndSection > 0
    ? fullSettings.preClassEndSection
    : 0
  if (start <= 1 && end <= 0) return true
  if (!c) return true

  const windowStart = sectionStartMinutes(start)
  const windowEnd = end <= 0 ? -1 : sectionEndMinutes(end)
  const courseStart = hmToMinutes(c.startTime)
  /* hmToMinutes / sectionStartMinutes 用 -1 表示非法或缺失，这里逐个排除 */
  if (windowStart >= 0 && courseStart >= 0 && (end <= 0 || windowEnd >= 0)) {
    if (windowEnd < 0) return courseStart >= windowStart
    if (windowStart <= windowEnd) return courseStart >= windowStart && courseStart <= windowEnd
  }
  /* 时间信息不全：退回节次比较 */
  const cs = toInt(c.startSection, 0)
  if (cs <= 0) return true
  if (cs < start) return false
  if (end > 0 && cs > end) return false
  return true
}

/** 第 n 节的结束时刻（分钟）；-1 表示节次表缺这一节或时间非法 */
function sectionEndMinutes(n) {
  const raw = fullSectionTimes[n]
  if (!raw) return -1
  const parts = String(raw).split('-')
  return hmToMinutes(parts[parts.length - 1].trim())
}

/**
 * 这门课此刻该不该出现在「快上课了」/课前提醒摘要里。
 * 开关关掉、或不在节次范围内，都不提醒。
 */
function shouldRemindCourse(c) {
  if (!preClassReminderOn()) return false
  return inReminderSections(c)
}

/** 手机若直接给了时段（'morning'/'afternoon'/'evening' 或 0/1/2）就照用 */
function normalizePeriodField(v) {
  if (v == null) return ''
  const s = String(v).trim()
  if (SECTION_META[s]) return s
  if (s === '0') return 'morning'
  if (s === '1') return 'afternoon'
  if (s === '2') return 'evening'
  return ''
}

function normalizeFullCourse(raw, index) {
  if (!raw || typeof raw !== 'object') return null
  const name = raw.name || ''
  if (!name) return null
  const day = raw.day != null ? toInt(raw.day, -1) : phoneDayToWatchDay(raw.dayOfWeek)
  if (day < 0) return null
  const selected = []
  if (Array.isArray(raw.selectedWeeks)) {
    for (let i = 0; i < raw.selectedWeeks.length; i++) {
      const w = toInt(raw.selectedWeeks[i], -1)
      if (w > 0) selected.push(w)
    }
  }
  return {
    id: raw.id != null ? String(raw.id) : 'f' + day + '-' + index,
    name: name,
    location: raw.location || raw.classroom || '',
    teacher: raw.teacher || '',
    day: day,
    startSection: toInt(raw.startSection, 0),
    endSection: toInt(raw.endSection, 0),
    isCustomTime: !!raw.isCustomTime,
    customStartTime: raw.customStartTime || '',
    customEndTime: raw.customEndTime || '',
    startWeek: toInt(raw.startWeek, 0),
    endWeek: toInt(raw.endWeek, 0),
    weekType: toInt(raw.weekType, 0),
    selectedWeeks: selected,
    periodsOverride: raw.periods || raw.sectionText || '',
    periodField: normalizePeriodField(raw.period != null ? raw.period : raw.section)
  }
}

/**
 * 写入整表（手机推送与缓存恢复共用）。传 null / 无 courses 时清空整表模式。
 * v4 整表是「全学期权威数据」：覆盖写入，无需清理任何旧协议的累积状态。
 * @param {object|null} data { courses, settings, times, at }
 *   at：这份数据「手机生成时刻」的毫秒时间戳（推送=当前时间，缓存=入缓存时刻），
 *   只用于周次校准，缺省时退回当前时间。
 */
function setFullSchedule(data) {
  if (!data || !Array.isArray(data.courses)) {
    fullCourses = []
    fullSettings = null
    fullSectionTimes = {}
    return
  }
  const settings = normalizeFullSettings(data.settings)
  fullSettings = settings
  calibrateWeekOffset(settings, data.at)
  fullSectionTimes = buildSectionTimes(settings, data.times)
  const list = []
  for (let i = 0; i < data.courses.length; i++) {
    const c = normalizeFullCourse(data.courses[i], i)
    if (c) list.push(c)
  }
  fullCourses = list
  setSpecialBlocks(data.specialBlocks)
  hasSynced = true
}

/** 清空整表状态（收到 clear 指令时用） */
function clearWeekState() {
  fullCourses = []
  fullSettings = null
  fullSectionTimes = {}
  weekOffset = 0
  dayOverrides = {}
  specialBlocks = []
  exams = []
}

/* ---------------------------------------------------------------------------
 * 特殊课程（specialBlocks）
 *
 * 与手机端 SpecialBlock / SpecialItem 对齐（core/.../data/model/TimeConfig.kt）：
 *   块    { id, name, startTime:'HH:mm', endTime:'HH:mm', items[] }
 *   安排  { id, name, startDay:1..7, endDay:1..7 }   // 手机域 1=周一..7=周日
 *
 * 与手机端 McpLocalServer.specialBlocksOnDay 一致：
 *   - 块没有逐日安排（items 为空）时不算当天的课；
 *   - 一天最多命中一条安排（firstOrNull 语义）；
 *   - 显示名 = 安排名非空 ? 安排名 : 块名；
 *   - 特殊课程无节次/周次概念，只按起止时间独立成段，不参与周次过滤。
 * --------------------------------------------------------------------------- */

function normalizeSpecialBlock(raw, index) {
  if (!raw || typeof raw !== 'object') return null
  const name = String(raw.name || '').trim()
  const startTime = String(raw.startTime || '').trim()
  const endTime = String(raw.endTime || '').trim()
  if (!name || !startTime || !endTime) return null
  const items = []
  if (Array.isArray(raw.items)) {
    for (let i = 0; i < raw.items.length; i++) {
      const it = raw.items[i]
      if (!it) continue
      const sd = toInt(it.startDay, -1)
      const ed = toInt(it.endDay, -1)
      if (sd < 1 || sd > 7 || ed < 1 || ed > 7 || ed < sd) continue
      items.push({
        id: it.id != null ? String(it.id) : 's' + index + '-' + i,
        name: String(it.name || '').trim(),
        startDay: sd,
        endDay: ed
      })
    }
  }
  return {
    id: raw.id != null ? String(raw.id) : 'sb' + index,
    name: name,
    startTime: startTime,
    endTime: endTime,
    items: items
  }
}

function setSpecialBlocks(list) {
  specialBlocks = []
  if (!Array.isArray(list)) return
  for (let i = 0; i < list.length; i++) {
    const b = normalizeSpecialBlock(list[i], i)
    if (b) specialBlocks.push(b)
  }
}

function getSpecialBlocks() {
  return specialBlocks.slice()
}

/** 某日生效的特殊课程条目（weekday 为手机域 1=周一..7=周日） */
function specialBlocksForDay(weekday) {
  if (weekday < 1 || weekday > 7 || !specialBlocks.length) return []
  const out = []
  for (let i = 0; i < specialBlocks.length; i++) {
    const b = specialBlocks[i]
    let hit = null
    for (let j = 0; j < b.items.length; j++) {
      const it = b.items[j]
      if (weekday >= it.startDay && weekday <= it.endDay) {
        hit = it
        break
      }
    }
    /* 没有逐日安排的块按「每天生效」处理（对齐手机课程表页的可见行为：
       SpecialGrid/TimelineScheduleView 画横带不按星期过滤）。hit 兜一个空安排，
       显示名自然回落到块名，id 用 0 保持与手机端 special_${id}_0 同构。 */
    if (!hit && b.items.length) continue
    out.push({
      id: 'special_' + b.id + '_' + (hit ? hit.id || 0 : 0),
      name: (hit ? hit.name : '') || b.name,
      blockName: b.name,
      location: '',
      teacher: '',
      startTime: b.startTime,
      endTime: b.endTime,
      startSection: 0,
      periods: '',
      section: resolveSection('', b.startTime),
      week: 0,
      special: true
    })
  }
  out.sort(byStartTime)
  return out
}

/** 把某日生效的特殊课程并入普通课程列表，并按开始时间排序 */
function mergeSpecials(base, date) {
  const weekday = date.getDay() === 0 ? 7 : date.getDay() // 手机域 1=周一..7=周日
  const specials = specialBlocksForDay(weekday)
  if (!specials.length) return base
  return base.concat(specials).sort(byStartTime)
}

/* ---------------------------------------------------------------------------
 * 考试日程（exams，协议 v4.4）
 *
 * 与特殊课程同一条「按日期并入当日列表」的思路，但考试自带日期，不按星期：
 *   - courseId 命中当天课程卡片 → 只在该卡右上角挂「考」（对应卡片即它）；
 *   - 没关联课程 / 关联的课当天不在列表 → 考试本身独立成卡（时间 = 考试时间，
 *     meta = 地点），同样挂「考」；与课程一起按开始时间排序。
 * 假期日课程清空，但考试照常显示（考试挂真实日期，不受假期影响）。
 * --------------------------------------------------------------------------- */

/** 归一化一条考试；日期非法 / 无名 / 时间非法的脏数据直接丢弃 */
function normalizeExam(raw, index) {
  if (!raw || typeof raw !== 'object') return null
  const date = String(raw.date || '').trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
  const name = String(raw.name || raw.title || '').trim()
  const startTime = String(raw.startTime || '').trim()
  const endTime = String(raw.endTime || '').trim()
  if (!name || !startTime || !endTime) return null
  return {
    id: raw.id != null ? String(raw.id) : 'ex' + index,
    date: date,
    name: name,
    startTime: startTime,
    endTime: endTime,
    location: String(raw.location || '').trim(),
    seat: String(raw.seat || '').trim(),
    courseId: raw.courseId != null ? String(raw.courseId) : '',
    courseName: String(raw.courseName || '').trim()
  }
}

function setExams(list) {
  exams = []
  if (!Array.isArray(list)) return
  for (let i = 0; i < list.length; i++) {
    const e = normalizeExam(list[i], i)
    if (e) exams.push(e)
  }
}

function getExams() {
  return exams.slice()
}

/** 某天的考试列表（dateKey 口径） */
function examsOnDate(date) {
  if (!exams.length) return []
  const key = dateKey(date)
  const out = []
  for (let i = 0; i < exams.length; i++) {
    if (exams[i].date === key) out.push(exams[i])
  }
  return out
}

/**
 * 把考试并入当日课程列表：
 *   1. 关联课程（courseId）当天在列表里 → 在那张卡上标 exam=true（对应卡片挂「考」）；
 *   2. 其余考试（未关联 / 关联的课不在当天）独立成卡，考试时间 + 地点。
 * 返回新列表；base 里的条目会被就地补 exam 标记（对象是 getTodayCourses 现造的，安全）。
 */
function mergeExams(base, date) {
  const list = examsOnDate(date)
  if (!list.length) return base
  const out = base.slice()
  for (let i = 0; i < list.length; i++) {
    const e = list[i]
    let linked = null
    if (e.courseId) {
      for (let j = 0; j < out.length; j++) {
        if (!out[j].special && !out[j].exam && String(out[j].id) === e.courseId) {
          linked = out[j]
          break
        }
      }
    }
    if (linked) {
      linked.exam = true
      continue
    }
    out.push({
      id: 'exam_' + e.id,
      name: e.courseName || e.name,
      location: e.location,
      teacher: e.seat ? '座位 ' + e.seat : '',
      startTime: e.startTime,
      endTime: e.endTime,
      startSection: 0,
      periods: '',
      section: resolveSection('', e.startTime),
      week: 0,
      special: false,
      exam: true
    })
  }
  out.sort(byStartTime)
  return out
}

/** 当天是否有考试（审计用） */
function hasExamOn(date) {
  return examsOnDate(date).length > 0
}

/**
 * 当前生效的教学周：直接采用手机 payload 里给的 current_week。
 * 它只代表「推送那一刻」的本周；翻看其它日期时用 weekForDate 推算。
 */
function activeWeek() {
  return fullSettings && fullSettings.currentWeek > 0 ? fullSettings.currentWeek : 0
}

/**
 * 整表模式下按日期推算教学周，公式与手机端
 * CourseScheduleDateBounds.calendarWeekForDate 完全一致：
 *   week = floorDiv(开学日到当天的天数 + (开学日星期-1), 7) + 1
 * 即第 1 周从「开学日所在周的周一」开始（周日起算的开学日，其周日属于第 1 周）。
 * 在此之上叠加 weekOffset 校准（见 calibrateWeekOffset）：
 * 手机端的实际教学周会把「调休合并周」（TeachingWeekReorganization）合并计数，
 * 日历公式不知道这些规则，合并周之后的周次会整体偏移 —— 用推送时刻手机给的
 * current_week 校准后，单双周在合并周之后不再翻转。
 * 推算不出（未下发/日期在第一周周一之前）返回 0，调用方回退到 activeWeek()。
 */
function weekForDate(date) {
  const ov = overrideFor(date)
  if (ov && ov.week > 0) return ov.week
  if (!fullSettings || !fullSettings.semesterStart) return 0
  const base = calendarWeekFor(date, fullSettings.semesterStart)
  if (base <= 0) return 0
  const week = base + weekOffset
  return week >= 1 ? week : 0
}

/** 日历周（不含校准）：第 1 周从开学日所在周的周一开始 */
function calendarWeekFor(date, start) {
  const d = date instanceof Date ? date : parseYmd(date)
  if (!d || !start) return 0
  const days = Math.round(
    (new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() -
      new Date(start.getFullYear(), start.getMonth(), start.getDate()).getTime()) /
      86400000
  )
  // JS getDay(): 0=周日；手机端 ISO dayOfWeek.value: 周一=1..周日=7，偏移取 value-1
  const startMondayOffset = start.getDay() === 0 ? 6 : start.getDay() - 1
  return Math.floor((days + startMondayOffset) / 7) + 1
}

/**
 * 用「手机生成这份数据那一刻」的 current_week 校准周次偏移：
 * offset = current_week - 那个时刻的日历周（限制 ±2，防异常值把全部周次带偏）。
 * 无调休合并周且开学日语义一致时 offset=0，行为不变。
 *
 * ⚠️ 基准时刻必须用 payload 时间戳（atMs），不能用 new Date()：
 * current_week 是**推送那一刻**的快照，若用「今天」去减，缓存放了几天再恢复时
 * 会把天数差当成合并周偏移 —— 周一跨周后 off=-1，整学期周次整体少一周，
 * 单双周跟着翻转，直到下一次手机推送才会自己纠正。
 */
function calibrateWeekOffset(settings, atMs) {
  weekOffset = 0
  if (!settings || !settings.semesterStart || settings.currentWeek <= 0) return
  const at = atMs && isFinite(atMs) ? new Date(atMs) : new Date()
  const cal = calendarWeekFor(at, settings.semesterStart)
  if (cal <= 0) return
  const off = settings.currentWeek - cal
  if (off >= -2 && off <= 2) weekOffset = off
}

/** 整表模式是否具备「渲染学期内任意一天」的条件（有课表且有学期起始日） */
function hasFullSemester() {
  return !!(fullSettings && fullSettings.semesterStart && fullCourses.length)
}

/**
 * 整表落库现状，供 sync 的「今天为什么没课」审计一次性取值。
 * 只暴露判课链路真正会用到的量，避免 sync 侧去摸模块内部变量。
 */
function getFullStats() {
  return {
    courses: fullCourses.length,
    semesterStart: fullSettings && fullSettings.semesterStart
      ? dateKey(fullSettings.semesterStart)
      : '',
    currentWeek: fullSettings ? fullSettings.currentWeek : 0,
    weekOffset: weekOffset,
    totalWeeks: fullSettings ? fullSettings.totalWeeks : 0
  }
}

/** 该日是否有手机下发的逐日裁决（有则以它为准，不再按星期/周次筛） */
function hasOverrideOn(date) {
  return !!overrideFor(date)
}

/** 该日星期几的课有几门（**不按周次过滤**）：0 = 这天本来就没排课 */
function countCoursesOnDay(date) {
  if (!fullCourses.length) return 0
  const day = phoneDayToWatchDay(date.getDay() === 0 ? 7 : date.getDay())
  if (day < 0) return 0
  let n = 0
  for (let i = 0; i < fullCourses.length; i++) {
    if (fullCourses[i].day === day) n += 1
  }
  return n
}

function weekTextFor(date, realNow) {
  const computed = weekForDate(date)
  if (computed > 0) return '第' + computed + '周'
  const week = activeWeek()
  if (week <= 0) return ''
  // 无法按日期推算周次时，只有「当前这一周」能确认周数，其它日期不乱标
  if (mondayKey(date) === mondayKey(realNow || new Date())) return '第' + week + '周'
  return ''
}

/**
 * 与手机端 Course.isActiveInWeek 逐分支一致（严格语义）：
 * selectedWeeks 优先；周次边界用原始值比较 —— endWeek=0（教务导入未解析出周次）的课
 * 在手机端任何一周都不显示，这里必须同样隐藏，否则非本周课程会泄漏显示。
 */
function isCourseActiveInWeek(c, week) {
  if (c.selectedWeeks && c.selectedWeeks.length) {
    for (let i = 0; i < c.selectedWeeks.length; i++) {
      if (c.selectedWeeks[i] === week) return true
    }
    return false
  }
  if (week < c.startWeek || week > c.endWeek) return false
  if (c.weekType === 1) return week % 2 === 1
  if (c.weekType === 2) return week % 2 === 0
  return true
}

/**
 * 某天查课用的教学周：优先按学期起始日推算（整表模式），
 * 推算不出（未下发开学日 / 日期在第一周周一之前）回退手机给的 current_week。
 * 调休的目标星期由 resolveDisplayDayKey 处理（改取哪一天的课），周次本身仍按当天算。
 */
function lookupWeekFor(date) {
  const computed = weekForDate(date)
  if (computed > 0) return computed
  // 有学期起始日却推算不出周次 = 该日期在学期开始之前：不能退回「当前周」，
  // 否则翻到开学前的日期会把本周的课显示出来（那些课那时候还不存在）。
  if (fullSettings && fullSettings.semesterStart) return 0
  // 完全没有学期起始日（payload 缺字段）：只能按手机给的 current_week 兜底。
  return activeWeek()
}

function hmToMinutes(hm) {
  const parts = String(hm || '').split(':')
  if (parts.length !== 2) return -1
  const h = parseInt(parts[0], 10)
  const m = parseInt(parts[1], 10)
  if (isNaN(h) || isNaN(m)) return -1
  return h * 60 + m
}

function sectionStartMinutes(section) {
  const range = fullSectionTimes[section]
  if (!range) return -1
  return hmToMinutes(String(range).split('-')[0])
}

/** 与手机端 Course.periodIndex 一致：优先用手机给的 period/section 字段，其次按墙钟，最后按节次号 */
function fullCourseSection(c) {
  if (c.periodField && SECTION_META[c.periodField]) return c.periodField
  const M = fullSettings ? fullSettings.morning || 0 : 0
  const A = fullSettings ? fullSettings.afternoon || 0 : 0
  const t = fullCourseTimes(c)
  const startMin = hmToMinutes(t.startTime)
  if (startMin >= 0) {
    let aStart = sectionStartMinutes(M + 1)
    if (aStart < 0) aStart = 12 * 60
    let eStart = sectionStartMinutes(M + A + 1)
    if (eStart < 0) eStart = 18 * 60 + 30
    if (startMin < aStart) return 'morning'
    if (startMin < eStart) return 'afternoon'
    return 'evening'
  }
  if (c.startSection > 0) {
    if (c.startSection <= M) return 'morning'
    if (c.startSection <= M + A) return 'afternoon'
    return 'evening'
  }
  return resolveSection('', '')
}

/** 'HH:mm' 形式校验 */
function isHm(v) {
  return /^\d{1,2}:\d{2}$/.test(String(v || ''))
}

/**
 * 与手机端 Course.getEffectiveStartTime / getEffectiveEndTime 一致。
 * payload 里已经带了手机解析好的时间就直接用（v2 的节次编号域不确定，
 * 用现成时间更可靠）；否则按全局节次号查 times 表。
 */
function fullCourseTimes(c) {
  if (isHm(c.customStartTime) && isHm(c.customEndTime)) {
    return { startTime: c.customStartTime, endTime: c.customEndTime }
  }
  const s = fullSectionTimes[c.startSection]
  const e = fullSectionTimes[c.endSection]
  return {
    startTime: s ? String(s).split('-')[0].trim() : '',
    endTime: e ? String(e).split('-').pop().trim() : ''
  }
}

function fullSectionText(c) {
  if (c.periodsOverride) return c.periodsOverride
  if (c.isCustomTime) return ''
  if (c.startSection <= 0 && c.endSection <= 0) return ''
  return c.startSection === c.endSection
    ? '第' + c.startSection + '节'
    : '第' + c.startSection + '-' + c.endSection + '节'
}

/** 整表模式下某天的展示课程（周次按手机给的值过滤；手机没给周次就不过滤） */
function fullCoursesForDay(day, week) {
  const out = []
  // 周次算不出来时**不能**退化成「不过滤」：那会把该星期几的全学期课程全铺到眼前
  // （学期开始前 / 学期起始日缺失都会走到这里）。学期外本来就该是空的。
  if (week <= 0) return out
  for (let i = 0; i < fullCourses.length; i++) {
    const c = fullCourses[i]
    if (c.day !== day) continue
    if (!isCourseActiveInWeek(c, week)) continue
    const t = fullCourseTimes(c)
    out.push({
      id: c.id,
      name: c.name,
      location: c.location,
      teacher: c.teacher,
      startTime: t.startTime,
      endTime: t.endTime,
      /* 节次随课程一起透出：课前提醒的节次范围判定在时间信息不全时按它回退
         （见 inReminderSections）；不带上就永远读到 0，等于「不限」。 */
      startSection: c.startSection,
      periods: fullSectionText(c),
      section: fullCourseSection(c),
      week: week
    })
  }
  out.sort(byStartTime)
  return out
}

/** 按开始时间排序：用分钟数比，避免 '8:00' 与 '14:00' 字符串比较出错 */
function byStartTime(a, b) {
  const x = hmToMinutes(a.startTime)
  const y = hmToMinutes(b.startTime)
  if (x !== y) return x - y
  return 0
}

let quoteText = ''

function setQuote(text) {
  quoteText = text || ''
}

function getQuote() {
  return quoteText
}

/**
 * 按开始时间推断上午/下午/晚上
 */
function resolveSection(section, startTime) {
  if (section && SECTION_META[section]) return section
  const hh = parseInt((startTime || '').split(':')[0], 10)
  if (isNaN(hh)) return 'afternoon'
  if (hh < 12) return 'morning'
  if (hh < 18) return 'afternoon'
  return 'evening'
}

function cloneCourse(course, index, dayKey) {
  return {
    id: course.id || dayKey + '-' + index,
    name: course.name || '',
    location: course.location || '',
    teacher: course.teacher || '',
    startTime: course.startTime || '',
    endTime: course.endTime || '',
    periods: course.periods || '',
    section: resolveSection(course.section, course.startTime)
  }
}

/**
 * 指定日期的课程（v4 整表：按目标星期取，周次按推算值过滤）。
 * 调休由 resolveDisplayDayKey 换成目标星期，假期返回 -1 表示当天不排课。
 */
function getTodayCourses(date) {
  const ov = overrideFor(date)
  if (ov) {
    // 手机已把当天要上的课逐条裁决完（含节次剔除后的实际清单）。
    // 课程条目与顶层 courses 同构（dayOfWeek 1-7），复用 normalizeFullCourse
    // 走同一条解析/时间链路，避免第二套取数代码；排序与 fullCoursesForDay 一致按开始时间。
    // 假期日课程清空，但**考试照常显示**（考试是日程不是课程，用户必须看到）。
    if (ov.holiday) return mergeExams([], date)
    const out = []
    const list = Array.isArray(ov.courses) ? ov.courses : []
    for (let i = 0; i < list.length; i++) {
      const c = normalizeFullCourse(list[i], i)
      if (!c) continue
      const t = fullCourseTimes(c)
      out.push({
        id: c.id,
        name: c.name,
        location: c.location,
        teacher: c.teacher,
        startTime: t.startTime,
        endTime: t.endTime,
        startSection: c.startSection,
        periods: fullSectionText(c),
        section: fullCourseSection(c),
        week: ov.week || 0
      })
    }
    out.sort(byStartTime)
    return mergeExams(mergeSpecials(out, date), date)
  }
  const day = resolveDisplayDayKey(date)
  // 假期日（day=-1）课程不排，但考试仍要显示（考试挂真实日期，不受假期影响）
  if (day < 0) return mergeExams([], date)
  return mergeExams(mergeSpecials(fullCoursesForDay(day, lookupWeekFor(date)), date), date)
}

/**
 * 指定日期的课程（周课表按星期取）
 */
function getCoursesForDate(date) {
  return getTodayCourses(date)
}

/**
 * 将课程按上午/下午/晚上分组，保持时间顺序
 */
function groupBySection(courses) {
  const buckets = {
    morning: [],
    afternoon: [],
    evening: []
  }
  for (let i = 0; i < courses.length; i++) {
    const c = courses[i]
    const key = buckets[c.section] ? c.section : 'afternoon'
    buckets[key].push(c)
  }
  const groups = []
  for (let i = 0; i < SECTION_ORDER.length; i++) {
    const key = SECTION_ORDER[i]
    if (buckets[key].length > 0) {
      groups.push({
        key: key,
        label: SECTION_META[key].label,
        courses: buckets[key]
      })
    }
  }
  return groups
}

/**
 * 找出正在上的课（开始含、结束不含；若当前无课则返回 null）
 */
function getCurrentCourse(courses, now, dayDate) {
  const base = dayDate || now
  for (let i = 0; i < courses.length; i++) {
    const c = courses[i]
    const start = parseCourseTime(c.startTime, base)
    const end = parseCourseTime(c.endTime, base)
    if (now.getTime() >= start.getTime() && now.getTime() < end.getTime()) {
      return c
    }
  }
  return null
}

/**
 * 找出下节课（今天尚未开始的第一节；若今天已上完则返回 null）
 */
function getNextCourse(courses, now, dayDate) {
  const base = dayDate || now
  for (let i = 0; i < courses.length; i++) {
    const c = courses[i]
    const start = parseCourseTime(c.startTime, base)
    if (start.getTime() > now.getTime()) {
      return c
    }
  }
  return null
}

function parseCourseTime(timeStr, baseDate) {
  const parts = (timeStr || '').split(':')
  const d = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate())
  d.setHours(parseInt(parts[0], 10) || 0, parseInt(parts[1], 10) || 0, 0, 0)
  return d
}

function getWeekdayName(date) {
  return WEEKDAYS[date.getDay()]
}

/**
 * 组装首页展示模型（与手机端今日页字段对齐）
 * viewDate：要查看的日期；realNow：真实当前时刻（用于状态/倒计时）
 * 上课中：顶部卡片显示正在上的课，倒计时为距下课；否则显示下节课与距上课。
 */
function buildHomeViewModel(viewDate, util, realNow) {
  const date = viewDate || new Date()
  const now = realNow || date
  const isToday = util.isSameDay(date, now)
  const courses = getCoursesForDate(date)
  const groups = groupBySection(courses)
  const current = isToday ? getCurrentCourse(courses, now, date) : null
  const next = isToday ? getNextCourse(courses, now, date) : null

  const sectionViews = []
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i]
    const items = []
    for (let j = 0; j < g.courses.length; j++) {
      const c = g.courses[j]
      const statusInfo = util.getCourseStatus(c, now, date)
      items.push({
        id: c.id,
        name: c.name,
        timeText: c.startTime + ' - ' + c.endTime,
        startTime: c.startTime,
        endTime: c.endTime,
        meta: buildMeta(c),
        status: statusInfo.status,
        countdown: statusInfo.countdown.text,
        special: !!c.special,
        exam: !!c.exam,
        section: c.section
      })
    }
    sectionViews.push({
      key: g.key,
      label: g.label,
      courses: items
    })
  }

  // 上课中优先展示当前课，倒计时改距下课；否则维持「下节课 + 距上课」
  const focus = current || next
  let nextView = null
  if (focus) {
    const isCurrent = !!current
    const base = date
    const target = isCurrent
      ? parseCourseTime(focus.endTime, base)
      : parseCourseTime(focus.startTime, base)
    const cd = isCurrent ? util.formatRemain(target, now) : util.formatCountdown(target, now)
    nextView = {
      id: focus.id,
      name: focus.name,
      label: isCurrent ? '正在上课' : '下节课',
      timeText: focus.startTime + ' - ' + focus.endTime,
      startTime: focus.startTime,
      endTime: focus.endTime,
      /* 节次范围判定要用：时间表缺失时退回按节次比较（见 inReminderSections） */
      startSection: focus.startSection || 0,
      meta: buildMeta(focus),
      countdown: cd.text
    }
  }

  const hasCourses = courses.length > 0
  let emptyState = 'none'
  if (!hasCourses) {
    if (isHolidayDate(date) || resolveDisplayDayKey(date) < 0) {
      emptyState = 'holiday'
    } else {
      emptyState = hasSynced ? 'no-class' : 'need-phone'
    }
  }

  return {
    isToday: isToday,
    weekday: getWeekdayName(date),
    dateText: util.formatDate(date),
    week: activeWeek(),
    weekText: weekTextFor(date, now),
    quote: quoteText,
    hasCourses: hasCourses,
    hasNext: !!nextView,
    nextCourse: nextView,
    groups: sectionViews,
    hasSynced: hasSynced,
    isHoliday: isHolidayDate(date),
    isSwap: isWorkSwapDate(date),
    holidayName: holidayNameFor(date),
    emptyState: emptyState
  }
}

/**
 * 卡片副文案：节次 | 地点 | 教师（与手机端一致，空字段自动省略）
 */
function buildMeta(course) {
  const parts = []
  if (course.periods) parts.push(course.periods)
  if (course.location) parts.push(course.location)
  if (course.teacher) parts.push(course.teacher)
  return parts.join(' | ')
}

export default {
  WEEKDAYS,
  SECTION_META,
  getTodayCourses,
  getCoursesForDate,
  groupBySection,
  getCurrentCourse,
  getNextCourse,
  setFullSchedule,
  clearWeekState,
  isFullMode,
  hasFullSemester,
  weekForDate,
  lookupWeekFor,
  activeWeek,
  weekTextFor,
  setQuote,
  getQuote,
  setHolidays,
  setDayOverrides,
  setSpecialBlocks,
  getSpecialBlocks,
  setExams,
  getExams,
  hasExamOn,
  getHolidays,
  isHolidayDate,
  holidayNameFor,
  isWorkSwapDate,
  findWorkSwap,
  /* 审计用：整表落库现状 / 当天有无逐日裁决 / 当天星期几排了几门（不按周次过滤） */
  getFullStats,
  hasOverrideOn,
  countCoursesOnDay,
  resolveDisplayDayKey,
  resolveSection,
  getWeekdayName,
  buildHomeViewModel,
  buildMeta,
  preClassLeadMinutes,
  preClassReminderOn,
  inReminderSections,
  shouldRemindCourse,
  markSynced,
  hasSyncedSchedule
}
