/**
 * export_file.js — 把课表写进文件，供 Canopus 原生模块读取。
 *
 * 为什么需要这一层
 * -------------
 * `D:\mimoProject\canopus version` 里的 `nexio_alert` 常驻模块负责「课前 N 分钟弹通知」。
 * 它拿不到 `@system.storage`：那是固件自己的键值服务，`/data` 下没有任何可读的
 * 落盘文件（模块侧 stat 全部 NOTFOUND）。但模块能读普通文件，快应用既读得到缓存、
 * 又写得了文件，所以由快应用把课表写出去。两种文件：
 *
 *   整表  nexio_schedule.json        {"exportedAt":<ms>,"payload":<整表>}
 *   摘要  nexio_alert_summary.json   {"v":1,"exportedAt":<ms>,"lead":<分>,"classes":[{at,name,loc}]}
 *
 * 模块优先用摘要（周次/调休/时区都在快应用侧算好了），没有摘要才退回整表，
 * 并按 `exportedAt` 挑最新的那份（见模块的 refresh_schedule）。
 *
 * 为什么**每个候选路径都写一遍**（而不是第一个成功就停）
 * ----------------------------------------------------
 * 快应用的 `internal://files/` 与模块 VFS 看到的目录不一定是同一处 —— 212 工程
 * （`../MI Band`）实测就是这个结论：整表只在某些候选上能被模块读到。
 * 所以这里把每个候选都写一遍，okPaths / failPaths 一并回报，
 * 既提高命中率，也留下了「到底哪条路通」的证据。
 *
 * 与 212 工程的关系：那边的 `exportScheduleToFile` / `exportSummaryToFile` 是同一份契约。
 * 本工程（Band 10 Pro，336）原先完全没有这块，表现就是手环上模块恒「源 未找到」——
 * Band 11 正常、Pro 不正常就是这个原因。
 *
 * 注意：`@system.file` 必须在 `manifest.json` 的 features 里声明，否则构建期就报
 * missing feature。这里用 `require` 而不是顶层 `import`，是为了在老固件没有该能力时
 * 安静降级，不影响课表查看与同步这条主路径。
 */
import storage from '@system.storage'

/** 与 sync.js 的 STORAGE_KEY 保持一致（缓存原文就是整表正文） */
const STORAGE_KEY = 'nexio.schedule.payload.v2'
/** 开关状态键（与 212 工程同名，用户看着是同一个功能） */
const REMIND_KEY = 'nexio_alert_remind_on'

/**
 * 整表候选。Pro 的包根是 `/data/app/<包名>/`（Band 11 是 `/data/quickapp/app/`），
 * 两族都写，哪个能被模块读到就用哪个。
 */
const SCHEDULE_URIS = [
  'internal://files/nexio_schedule.json',
  'internal://cache/nexio_schedule.json',
  '/data/app/files/com.haooz.chedule/files/nexio_schedule.json',
  '/data/app/com.haooz.chedule/files/nexio_schedule.json',
  '/data/quickapp/files/com.haooz.chedule/files/nexio_schedule.json',
  '/data/nexio_schedule.json'
]

const SUMMARY_URIS = [
  'internal://files/nexio_alert_summary.json',
  'internal://cache/nexio_alert_summary.json',
  '/data/app/files/com.haooz.chedule/files/nexio_alert_summary.json',
  '/data/app/com.haooz.chedule/files/nexio_alert_summary.json',
  '/data/quickapp/files/com.haooz.chedule/files/nexio_alert_summary.json',
  '/data/nexio_alert_summary.json'
]

/** 节流：手机频繁推同一张课表时不必反复擦写闪存 */
const SCHEDULE_GAP_MS = 60 * 1000

/**
 * 模块回执候选（模块 1.9.29 起每次激活时写这个文件）。
 *
 * 用途只有一个：让关于页知道「Nexio_Alert 装没装」。
 * Vela 侧没有任何 API 能查 Canopus 模块列表，所以由模块反过来留一份文件，
 * 这里读到就算已安装，全读不到就算未安装（关于页据此灰掉开关 + 红字提示）。
 *
 * 1.9.29 的两处修正，这一版要跟：模块优先把回执写在「它刚读到的课表的同一目录」，
 * 然后才退到分区根目录。所以 internal://files / internal://cache 仍排最前，
 * 再把 tmp / mass 和四个绝对路径补齐 —— 1.9.27 只写分区根目录时读不到，
 * 很可能就是分区根不可写，模块退到了别的分区而我们没查那几个。
 */
const ACK_URIS = [
  'internal://files/nexio_alert_ack.json',
  'internal://cache/nexio_alert_ack.json',
  'internal://tmp/nexio_alert_ack.json',
  'internal://mass/nexio_alert_ack.json',
  /* Band 11：internal://files 的真身（模块报过来的整表路径就在这儿） */
  '/data/quickapp/files/com.haooz.chedule/files/nexio_alert_ack.json',
  '/data/quickapp/app/com.haooz.chedule/files/nexio_alert_ack.json',
  /* Band 10 Pro：包根在 /data/app/<包名>/ */
  '/data/app/com.haooz.chedule/files/nexio_alert_ack.json',
  '/data/app/files/com.haooz.chedule/files/nexio_alert_ack.json',
  /* 分区根（模块写不进应用目录时的退路） */
  '/data/files/nexio_alert_ack.json',
  '/data/cache/nexio_alert_ack.json',
  '/data/tmp/nexio_alert_ack.json',
  '/data/mass/nexio_alert_ack.json'
]

let lastScheduleAt = 0
let lastScheduleSig = ''
let lastResult = { ok: false, path: '', len: 0, at: 0, err: '尚未导出', okPaths: [], failPaths: [] }

function fileApi() {
  try {
    // eslint-disable-next-line global-require
    return require('@system.file')
  } catch (e) {
    return null
  }
}

/** 把 URI 缩成一眼能认的短标签，供界面显示（写成功/失败各占一行放不下全名） */
function shortUri(uri) {
  if (!uri) return ''
  if (uri.indexOf('internal://files') === 0) return 'files'
  if (uri.indexOf('internal://cache') === 0) return 'cache'
  if (uri.indexOf('/data/app/files/') === 0) return 'app/files'
  if (uri.indexOf('/data/app/com.haooz.chedule') === 0) return 'app/pkg'
  if (uri.indexOf('/data/quickapp/files') === 0) return 'qa/files'
  if (uri.indexOf('/data/quickapp/app') === 0) return 'qa/app'
  if (uri.indexOf('/data/') === 0) return 'data'
  return uri
}

/**
 * 「我们最近一次成功写文件的目录」。
 *
 * 用途：模块把回执写在**它读到课表的那个目录**里，而那正是我们写成功过的目录。
 * 所以读回执时先读这个目录 —— 它比任何猜出来的路径都可靠。
 * 两个平台映射不一样（Band 11 的 internal://files 落在
 * /data/quickapp/files/<包名>/files，Band 10 Pro 在 /data/app/… ），
 * 写成功的那个 URI 天然带着正确的那份。
 */
let writeDir = ''

/** 'internal://files/a.json' -> 'internal://files'；'/data/x/y/a.json' -> '/data/x/y' */
function dirOf(uri) {
  if (!uri) return ''
  const i = uri.lastIndexOf('/')
  if (i <= 0) return ''
  /* internal://files 这类只有两段，不能把 scheme 也切掉 */
  if (uri.indexOf('internal://') === 0) {
    return i > 9 ? uri.substring(0, i) : uri
  }
  return uri.substring(0, i)
}

/** 依次写所有候选，全部写完后回调；有一个成功就算 ok */
function writeAll(uris, index, text, cb, okPaths, failPaths) {
  const api = fileApi()
  if (!api || typeof api.writeText !== 'function') {
    cb({ ok: false, okPaths: okPaths, failPaths: failPaths, err: '无 writeText' })
    return
  }
  if (index >= uris.length) {
    /* 记下「写得进去的那个目录」：模块会把回执写在同一个目录里，
       这里读回来就是对得上的。详见 readAck 的注释。 */
    if (okPaths.length) writeDir = dirOf(okPaths[0])
    cb({
      ok: okPaths.length > 0,
      path: okPaths.length ? okPaths[0] : '',
      okPaths: okPaths,
      okShort: okPaths.map(shortUri),
      failShort: failPaths.map(function (p) { return shortUri(p.split('(')[0]) }),
      failPaths: failPaths,
      err: okPaths.length ? '' : '所有路径都写不进去'
    })
    return
  }
  const uri = uris[index]
  try {
    api.writeText({
      uri: uri,
      text: text,
      success: function () {
        okPaths.push(uri)
        writeAll(uris, index + 1, text, cb, okPaths, failPaths)
      },
      fail: function (data, code) {
        failPaths.push(uri + '(' + code + ')')
        writeAll(uris, index + 1, text, cb, okPaths, failPaths)
      }
    })
  } catch (e) {
    failPaths.push(uri + '(throw)')
    writeAll(uris, index + 1, text, cb, okPaths, failPaths)
  }
}

function finish(cb, result, extra) {
  lastResult = result
  if (typeof cb === 'function') cb(result)
  return result
}

/**
 * 写整表。payloadJson 就是缓存里存的原文（逐字节相同，不会分叉）。
 * @param {string} payloadJson
 * @param {function=} cb
 * @param {boolean=} force 跳过节流
 */
function writeSchedule(payloadJson, cb, force) {
  const now = Date.now()
  if (!payloadJson) {
    finish(cb, { ok: false, path: '', len: 0, at: now, err: '没有可导出的课表', okPaths: [], failPaths: [] })
    return
  }
  if (!force && lastScheduleAt > 0 && now - lastScheduleAt < SCHEDULE_GAP_MS && payloadJson === lastScheduleSig) {
    finish(cb, { ok: true, path: lastResult.path, len: lastResult.len, at: lastResult.at, err: '节流跳过', okPaths: lastResult.okPaths || [], failPaths: [] })
    return
  }
  lastScheduleAt = now
  lastScheduleSig = payloadJson
  const text = '{"exportedAt":' + now + ',"payload":' + payloadJson + '}'
  writeAll(SCHEDULE_URIS, 0, text, function (r) {
    r.len = text.length
    r.at = now
    finish(cb, r)
  }, [], [])
}

/**
 * 写「今天剩余的课」摘要（开关打开时用这条，模块直接按 at 弹通知）。
 * @param {string} summaryJson
 * @param {function=} cb
 * @param {boolean=} force
 */
function writeSummary(summaryJson, cb, force) {
  const now = Date.now()
  if (!summaryJson) {
    finish(cb, { ok: false, path: '', len: 0, at: now, err: '没有摘要内容', okPaths: [], failPaths: [] })
    return
  }
  writeAll(SUMMARY_URIS, 0, summaryJson, function (r) {
    r.len = summaryJson.length
    r.at = now
    finish(cb, r)
  }, [], [])
}

/** 清空课表时把两种文件都删掉，免得模块继续按旧课表提醒 */
function removeExports(cb) {
  const api = fileApi()
  if (!api || typeof api['delete'] !== 'function') {
    finish(cb, { ok: false, path: '', len: 0, at: Date.now(), err: '无 delete', okPaths: [], failPaths: [] })
    return
  }
  const all = SCHEDULE_URIS.concat(SUMMARY_URIS)
  const okPaths = []
  const failPaths = []
  let left = all.length
  for (let i = 0; i < all.length; i++) {
    const uri = all[i]
    try {
      api['delete']({
        uri: uri,
        success: function () { okPaths.push(uri); done() },
        fail: function () { failPaths.push(uri); done() }
      })
    } catch (e) {
      failPaths.push(uri + '(throw)')
      done()
    }
  }
  function done() {
    left -= 1
    if (left > 0) return
    finish(cb, { ok: true, path: '', len: 0, at: Date.now(), err: '', okPaths: okPaths, failPaths: failPaths })
  }
}

/** 直接读缓存再导出（冷启动、手机没推、只有本地缓存的场景） */
function exportFromCache(cb, force) {
  try {
    storage.get({
      key: STORAGE_KEY,
      success: function (data) {
        let value = data
        if (value && typeof value === 'object') {
          if (value.value != null) value = value.value
          else if (value.data != null) value = value.data
        }
        writeSchedule(typeof value === 'string' ? value : '', cb, force)
      },
      fail: function (data, code) {
        finish(cb, { ok: false, path: '', len: 0, at: Date.now(), err: '读缓存失败 code=' + code, okPaths: [], failPaths: [] })
      }
    })
  } catch (e) {
    finish(cb, { ok: false, path: '', len: 0, at: Date.now(), err: String(e), okPaths: [], failPaths: [] })
  }
}

/** 课前提醒开关的持久化（storage 键与 212 工程一致） */function loadRemindSwitch(cb) {
  try {
    storage.get({
      key: REMIND_KEY,
      success: function (data) {
        const v = (data && data.value != null) ? data.value : data
        if (typeof cb === 'function') cb(v === '1' || v === 1 || v === true)
      },
      fail: function () {
        if (typeof cb === 'function') cb(false)
      }
    })
  } catch (e) {
    if (typeof cb === 'function') cb(false)
  }
}

function saveRemindSwitch(on, cb) {
  try {
    storage.set({
      key: REMIND_KEY,
      value: on ? '1' : '0',
      success: function () {
        if (typeof cb === 'function') cb(true)
      },
      fail: function () {
        if (typeof cb === 'function') cb(false)
      }
    })
  } catch (e) {
    if (typeof cb === 'function') cb(false)
  }
}

/**
 * 读模块回执：判断 Canopus 模块装没装。
 *
 * 回调参数：{ ok: boolean, text: string, uri: string, tried: number }
 * ok=true 只代表「读到了文件」，内容不作为契约（模块可能改字段）；
 * 真正要判断的东西只有一件——文件在不在。
 *
 * 候选顺序（1.0.1 起）：
 *   0. **我们最近一次写成功的那个目录** —— 模块就写在它读到课表的那个目录，
 *      也就是这里，所以这条命中率最高，而且天然适配两套 internal:// 映射；
 *   1.. 静态候选表（internal://files|cache|tmp|mass + 四个 /data 绝对路径 +
 *      Band 11 的 /data/quickapp/files/<包名>/files）。
 *
 * 注意 readText 的失败回调在「文件不存在」以外（无权限、非法 URI）也会走，
 * 所以全部试完才算未安装，不能第一个失败就下结论。
 */
function ackUris() {
  const list = []
  if (writeDir) list.push(writeDir + '/nexio_alert_ack.json')
  for (let i = 0; i < ACK_URIS.length; i++) {
    if (list.indexOf(ACK_URIS[i]) < 0) list.push(ACK_URIS[i])
  }
  return list
}

function readAck(cb) {
  const api = fileApi()
  const uris = ackUris()
  const done = function (result) {
    if (typeof cb === 'function') cb(result)
  }
  if (!api || typeof api.readText !== 'function') {
    done({ ok: false, text: '', uri: '', tried: 0, err: '无 readText' })
    return
  }
  let index = 0
  const next = function () {
    if (index >= uris.length) {
      done({ ok: false, text: '', uri: '', tried: uris.length, err: '候选都试过了，没有回执' })
      return
    }
    const uri = uris[index]
    index += 1
    try {
      api.readText({
        uri: uri,
        success: function (text) {
          done({ ok: true, text: String(text == null ? '' : text), uri: uri, tried: index, err: '' })
        },
        fail: function () {
          next()
        }
      })
    } catch (e) {
      next()
    }
  }
  next()
}

export default {
  writeSchedule: writeSchedule,
  writeSummary: writeSummary,
  exportFromCache: exportFromCache,
  removeExports: removeExports,
  loadRemindSwitch: loadRemindSwitch,
  saveRemindSwitch: saveRemindSwitch,
  readAck: readAck,
  SCHEDULE_URIS: SCHEDULE_URIS,
  SUMMARY_URIS: SUMMARY_URIS,
  ACK_URIS: ACK_URIS,
  REMIND_KEY: REMIND_KEY,
  getLastResult: function () { return lastResult },
  /** 最近一次写成功的目录（诊断用：模块把回执写在同一个目录） */
  getWriteDir: function () { return writeDir }
}
