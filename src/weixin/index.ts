import process from 'node:process'
import { blue, green, red, yellow } from 'kolorist'
import type { Browser, ElementHandle, Page } from 'puppeteer'
import puppeteer from 'puppeteer'
import type { Ora } from 'ora'
import ora from 'ora'
import prompts from 'prompts'
import { ACTION, VIEWPORT, WEIXIN_URL, __DEV__ } from '../constants'
import { onCancel, pathResolve, showQrCodeToTerminal, sleep } from '../utils'

let browser: Browser
let page: Page

let spinner: Ora
let options: InputOptions
/** 提审流程中的版本管理页（提审表单在新标签页打开） */
let originPage: Page | null = null
/** 提审流程中的提审表单页 */
let submitFormPage: Page | null = null

const VERSION_MANAGE_URL = 'https://mp.weixin.qq.com/wxamp/wacodepage/getcodepage'
/** 提审表单页在新标签页打开，URL 中包含该片段 */
const SUBMIT_PAGE_URL_KEY = 'wxamp/wadevelopcode/get_class'

/**
 * 语义化选择器：只依赖稳定的业务 class / 文案，不依赖 nth-child 等位置路径
 */
const SEL = {
  accountMenuItem: '.menu_box_account_info_item',
  accountName: '.menu_box_account_info_name',
  switchDialog: '.switch_account_dialog',
  accountItem: '.switch_account_dialog .account_item',
  /** 审核版本区块 */
  reviewBox: '.mod_default_box.code_version_test',
  /** 开发版本区块 */
  devLog: '.mod_default_box.code_version_dev .code_version_log',
  dialog: '.weui-desktop-dialog',
} as const

type ReviewVersionInfo = { version: string, status: string } | null

/**
 * 轮询等待条件满足
 */
async function waitFor(condition: () => Promise<boolean>, timeoutMs: number, intervalMs = 500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  do {
    try {
      if (await condition())
        return true
    }
    catch {
      // 页面跳转期间 evaluate 可能失败，继续轮询
    }
    await sleep(intervalMs)
  } while (Date.now() < deadline)
  return false
}

/**
 * 通用重试机制
 */
async function retryOperation<T>(
  operation: () => Promise<T>,
  operationName: string,
  maxRetries = 3,
  delayMs = 2000,
): Promise<T> {
  let lastError: Error | null = null

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      if (attempt > 1) {
        spinner.info(`重试第 ${attempt - 1} 次: ${operationName}`)
        await sleep(delayMs)
      }
      return await operation()
    }
    catch (error) {
      lastError = error as Error
      const errorMessage = (error as { message: string })?.message || '未知错误'

      if (attempt === maxRetries) {
        spinner.fail(`${operationName} 失败 (已重试 ${maxRetries} 次): ${errorMessage}`)
        break
      }

      spinner.warn(`${operationName} 失败 (尝试 ${attempt}/${maxRetries}): ${errorMessage}`)
    }
  }

  throw lastError || new Error(`${operationName} 失败`)
}

/**
 * 检查页面是否有效
 */
function isPageValid(): boolean {
  try {
    return page && !page.isClosed()
  }
  catch {
    return false
  }
}

/**
 * 从 URL 中提取 token
 */
function getUrlToken(url: string): string | null {
  try {
    return new URL(url).searchParams.get('token')
  }
  catch {
    return null
  }
}

/**
 * 安全地导航到指定 URL
 */
async function safeGoto(url: string, description = '页面导航'): Promise<void> {
  try {
    // 首先尝试使用 domcontentloaded，更快
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 })
  }
  catch (error) {
    const errorMessage = (error as { message: string })?.message || ''
    if (errorMessage.includes('timeout')) {
      // 如果超时，尝试使用更宽松的策略
      spinner.warn(`${description}超时，尝试继续...`)
      try {
        await page.goto(url, { waitUntil: 'load', timeout: 20000 })
      }
      catch {
        // 最后一招：不等待任何事件
        await page.goto(url, { waitUntil: 'networkidle2', timeout: 15000 })
      }
    }
    else {
      throw error
    }
  }
  // 给页面一些时间渲染
  await sleep(2000)
}

/**
 * 获取当前页面的token，支持多种场景
 */
async function getToken(): Promise<string> {
  // 验证页面状态
  if (!isPageValid())
    throw new Error('页面已关闭或无效')

  // 场景1: URL中有token参数
  const urlToken = getUrlToken(page.url())
  if (urlToken)
    return urlToken

  // 场景2: 从页面链接中获取token
  try {
    const tokenFromPage = await page.evaluate(() => {
      const links = document.querySelectorAll('a[href*="token="]')
      for (const link of links) {
        const href = (link as HTMLAnchorElement).href
        const match = href.match(/token=([^&]+)/)
        if (match?.[1])
          return match[1]
      }
      return null
    })

    if (tokenFromPage)
      return tokenFromPage
  }
  catch {
    // 继续尝试其他方法
  }

  // 场景3: 等待页面跳转到带token的页面
  spinner.info('等待页面跳转...')
  await sleep(3000)

  const newToken = getUrlToken(page.url())
  if (newToken)
    return newToken

  throw new Error('无法获取token，请检查登录状态')
}

/**
 * 在可见的对话框中点击文字匹配的按钮
 * @param buttonTexts 按钮文字（任一匹配即可）
 * @param dialogText 对话框必须包含的文字，用于定位特定对话框
 */
async function clickDialogButton(buttonTexts: string[], dialogText?: string): Promise<boolean> {
  if (!isPageValid())
    return false
  return page.evaluate(({ buttonTexts, dialogText }) => {
    const isVisible = (el: Element) => (el as HTMLElement).offsetParent !== null
    const dialogs = [...document.querySelectorAll('.weui-desktop-dialog')].filter(isVisible)
    for (const dialog of dialogs) {
      if (dialogText && !(dialog.textContent || '').includes(dialogText))
        continue
      const buttons = [...dialog.querySelectorAll('button, .weui-desktop-btn')]
      const btn = buttons.find(b => buttonTexts.some(text => (b.textContent || '').includes(text)))
      if (btn && isVisible(btn) && !(btn as HTMLButtonElement).disabled && !btn.classList.contains('weui-desktop-btn_disabled')) {
        (btn as HTMLElement).click()
        return true
      }
    }
    return false
  }, { buttonTexts, dialogText }).catch(() => false)
}

const QR_IMAGE_SELECTOR = 'img.login__type__container__scan__qrcode'
const QR_FRAME_SELECTOR = '.login_frame.input_login'

interface QrCodeState {
  visible: boolean
  loaded: boolean
  src: string
  /** 页面提示二维码已失效/过期 */
  expired: boolean
}

/**
 * 读取登录页二维码的当前状态
 */
async function getQrCodeState(): Promise<QrCodeState | null> {
  if (!isPageValid())
    return null
  return page.evaluate(({ imgSel, frameSel }) => {
    const img = document.querySelector<HTMLImageElement>(imgSel)
    const frame = document.querySelector(frameSel)
    if (!img || !frame)
      return null
    const style = getComputedStyle(img)
    const rect = img.getBoundingClientRect()
    const visible = style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0
    const text = frame.textContent || ''
    return {
      visible,
      loaded: img.complete && img.naturalWidth > 0,
      src: img.getAttribute('src') || '',
      expired: /失效|过期/.test(text),
    }
  }, { imgSel: QR_IMAGE_SELECTOR, frameSel: QR_FRAME_SELECTOR }).catch(() => null)
}

function isQrCodeReady(state: QrCodeState | null): state is QrCodeState {
  return !!state && state.visible && state.loaded && !state.expired
}

/**
 * 刷新二维码：优先点击「刷新」链接，否则点击二维码图片本身
 */
async function refreshQrCode(): Promise<void> {
  const staleSrc = (await getQrCodeState())?.src || ''
  await page.evaluate((frameSel) => {
    const frame = document.querySelector(frameSel)
    if (!frame)
      return
    const isVisible = (el: Element) => {
      const style = getComputedStyle(el)
      const rect = el.getBoundingClientRect()
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0
    }
    const refreshLink = [...frame.querySelectorAll('a, span, p, div')]
      .find(el => isVisible(el) && el.children.length <= 1 && /刷新|重新获取/.test(el.textContent || ''))
    const target = refreshLink || frame.querySelector('img.login__type__container__scan__qrcode')
    ;(target as HTMLElement | null)?.click()
  }, QR_FRAME_SELECTOR).catch(() => {})

  // 刷新会重新请求二维码，需要等到图片 src 变化且新图加载完成
  await waitFor(async () => {
    const state = await getQrCodeState()
    return isQrCodeReady(state) && state.src !== staleSrc
  }, 15 * 1000, 300)
}

/**
 * 确保登录页处于二维码登录模式
 *
 * 扫码区块里有两套内容：「微信快捷登录」（电脑端微信已登录时默认展示，内嵌本地 iframe）
 * 和「扫码登录」（二维码图片，默认隐藏）。点击「扫码登录」链接后页面会重新请求一张二维码，
 * 旧二维码随即作废，所以必须等到新图加载完成才能使用。
 */
async function ensureQrLogin(): Promise<void> {
  // 登录页加载后的状态会变化：先短暂处于二维码模式（图片未加载），
  // 若检测到电脑端微信已登录，约 1 秒后翻转为「快捷登录」模式，「扫码登录」链接此时才出现。
  // 因此这里用一个状态机持续观察，而不是只判定一次。
  const deadline = Date.now() + 20 * 1000
  /** 最近一次点击「扫码登录」时二维码的 src，用于确认之后刷新出了新图 */
  let clickedSrc: string | null = null
  let everClicked = false

  while (Date.now() < deadline) {
    const state = await getQrCodeState()
    if (state) {
      if (isQrCodeReady(state) && (clickedSrc === null || state.src !== clickedSrc)) {
        // 二维码可能先于模式翻转加载完成，需要确认状态稳定（几秒后仍是二维码模式）
        await sleep(3000)
        const settled = await getQrCodeState()
        if (isQrCodeReady(settled) && settled.src === state.src)
          return
        continue
      }

      // 二维码不可见（如页面又翻转为快捷登录）：点击「扫码登录」切换
      if (!state.visible) {
        const clicked = await page.evaluate(() => {
          const isVisible = (el: Element) => {
            const style = getComputedStyle(el)
            const rect = el.getBoundingClientRect()
            return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0
          }
          const link = [...document.querySelectorAll<HTMLAnchorElement>('a.login__type__container__link_text')]
            .find(el => isVisible(el) && (el.textContent || '').includes('扫码登录'))
          if (!link)
            return false
          link.click()
          return true
        }).catch(() => false)
        if (clicked) {
          clickedSrc = state.src
          everClicked = true
        }
      }
    }
    await sleep(300)
  }

  throw new Error(everClicked ? '切换到二维码登录失败' : '登录页未显示二维码，且找不到「扫码登录」切换入口')
}

/**
 * 获取登录二维码并等待扫码登录
 */
export async function getLoginScanCode(opts: InputOptions = options) {
  spinner = ora('正在获取登录二维码...').start()
  browser = await puppeteer.launch({
    headless: __DEV__ ? false : opts.headless,
    // 页面跳转期间个别调用会挂起，缩短协议超时以便尽快失败并重试（默认 180 秒）
    protocolTimeout: 30 * 1000,
    // 可选：指定持久化的浏览器数据目录（环境变量 TINY_APP_USER_DATA_DIR），登录态可跨运行复用
    ...(process.env.TINY_APP_USER_DATA_DIR ? { userDataDir: process.env.TINY_APP_USER_DATA_DIR } : {}),
    args: [
      '--lang=zh-CN',
      // 禁止 Chrome 对后台/被遮挡的标签页暂停渲染：否则依赖渲染帧的操作
      // （waitForSelector 轮询、ElementHandle.click 的可视性检测）会一直挂起
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
    ],
  })
  page = await browser.newPage()
  await page.setViewport(VIEWPORT)
  await page.goto(WEIXIN_URL, { waitUntil: 'load', timeout: 60000 })

  // 使用持久化数据目录时可能 already 登录，公众平台会直接跳转到带 token 的后台
  if (getUrlToken(page.url())) {
    spinner.succeed('检测到已登录，跳过扫码')
    return
  }

  const imgSelector = '.login_frame.input_login'
  await page.waitForSelector(imgSelector, { timeout: 30000 })

  // 电脑端微信已登录时，登录页默认展示「快捷登录」，这里始终切换为二维码登录
  await ensureQrLogin()

  const loginCodeImagePath = pathResolve('../cache/login-qr.png')
  // 二维码会定期刷新，截图可能碰上页面跳转/元素失效，失败则重试
  let printAttempts = 0
  const printScanCode = async (): Promise<string> => {
    if (printAttempts++ >= 5)
      throw new Error('登录二维码识别失败，请重新运行')
    // 页面可能在此期间翻转为「快捷登录」模式，截图前确认二维码仍然可见
    if (!isQrCodeReady(await getQrCodeState()))
      await ensureQrLogin()
    try {
      const loginCode = await page.$(imgSelector)
      if (!loginCode)
        throw new Error('未找到登录二维码')
      await loginCode.screenshot({ path: loginCodeImagePath, type: 'png' })
      return await showQrCodeToTerminal(loginCodeImagePath)
    }
    catch (error) {
      // 期间已完成登录则无需再打印
      if (getUrlToken(page.url()))
        return ''
      if (printAttempts >= 5)
        throw error
      await sleep()
      return printScanCode()
    }
  }
  const scanCode = await printScanCode()
  spinner.succeed(yellow('请使用微信扫描二维码登录微信公众平台'))
  console.log(scanCode)

  // 扫码确认后页面会立即跳转到带 token 的后台页面，不再依赖页面上的"成功"图标
  // （图标只闪现不到 1 秒，waitForSelector 会在跳转时挂死）
  const loginDeadline = Date.now() + 5 * 60 * 1000
  let loggedIn = false
  while (Date.now() < loginDeadline) {
    if (!isPageValid())
      break
    if (getUrlToken(page.url())) {
      loggedIn = true
      break
    }

    // 二维码过期后自动刷新并重新打印；页面翻转为「快捷登录」时重新切换
    const state = await getQrCodeState()
    if (state?.expired) {
      spinner.info('二维码已失效，正在刷新...')
      await refreshQrCode().catch(() => {})
    }
    else if (state && !state.visible) {
      spinner.info('登录页切换为快捷登录模式，正在切回二维码登录...')
      await ensureQrLogin().catch(() => {})
    }
    if (state && (state.expired || !state.visible) && isQrCodeReady(await getQrCodeState())) {
      await printScanCode().then((code) => {
        spinner.clear()
        console.clear()
        spinner.succeed(yellow('请使用微信扫描二维码登录微信公众平台'))
        console.log(code)
      }).catch(() => {})
    }

    await sleep(1000)
  }
  if (!loggedIn)
    throw new Error('登录超时，请重新运行')
  spinner.succeed('扫码成功')

  // 等待后台首页渲染完成
  spinner.start('正在进入管理后台...')
  const ready = await waitFor(async () => {
    if (!isPageValid())
      return false
    return page.evaluate(sel => document.querySelectorAll(sel).length > 0, SEL.accountMenuItem).catch(() => false)
  }, 30 * 1000, 500)
  if (!ready)
    throw new Error('进入管理后台失败，请重新运行')
  spinner.succeed('进入管理后台成功')
}

/**
 * 打开「切换账号」弹窗
 */
async function openSwitchAccountDialog(): Promise<boolean> {
  const clicked = await page.evaluate((sel) => {
    const btn = [...document.querySelectorAll(sel)].find(el => el.textContent?.trim() === '切换账号') as HTMLElement | undefined
    if (!btn)
      return false
    btn.click()
    return true
  }, SEL.accountMenuItem).catch(() => false)

  if (!clicked)
    return false

  await page.waitForSelector(SEL.accountItem, { visible: true, timeout: 15000 })
  return true
}

/**
 * 关闭「切换账号」弹窗
 */
async function closeSwitchAccountDialog(): Promise<void> {
  await page.evaluate(() => {
    const dialog = document.querySelector('.switch_account_dialog')
    if (!dialog)
      return
    // 优先点右上角关闭图标，其次点「取消」按钮
    const closer = dialog.querySelector('.close_icon') || dialog.querySelector('.weui-desktop-btn_default')
    ;(closer as HTMLElement | null)?.click()
  }).catch(() => {})
  await page.waitForSelector(SEL.switchDialog, { hidden: true, timeout: 5000 }).catch(() => page.keyboard.press('Escape'))
}

/**
 * 获取所有可用账号列表
 */
export async function getAllAvailableAccounts(): Promise<AccountInfo[]> {
  try {
    spinner.start('正在获取账号列表...')

    // 验证页面状态
    if (!isPageValid())
      throw new Error('页面已关闭或无效')

    await page.waitForSelector(SEL.accountMenuItem, { timeout: 20000 })

    // 没有「切换账号」入口，说明只有当前一个账号
    if (!(await openSwitchAccountDialog())) {
      const currentAccountName = await page.evaluate(sel => document.querySelector(sel)?.textContent?.trim() || '当前账号', SEL.accountName)
      spinner.succeed('获取账号列表完成')
      return [{
        name: currentAccountName,
        email: '',
        index: 0,
        display: currentAccountName,
      }]
    }

    await sleep(500)

    // 获取所有可切换的账号
    const accounts = await page.evaluate((sel) => {
      const accountItems = document.querySelectorAll(sel)
      return Array.from(accountItems).map((item, index) => {
        const nameElement = item.querySelector('.account_name')
        const emailElement = item.querySelector('.account_email')
        const name = nameElement?.textContent?.trim() || `账号${index + 1}`
        const email = emailElement?.textContent?.trim() || ''
        return {
          name,
          email,
          index,
          display: email ? `${name} (${email})` : name,
        }
      })
    }, SEL.accountItem)

    await closeSwitchAccountDialog()

    if (accounts.length === 0)
      throw new Error('账号列表为空')

    spinner.succeed('获取账号列表完成')
    return accounts
  }
  catch (error) {
    const errorMessage = (error as { message: string })?.message || '未知错误'
    spinner.fail(`获取账号列表失败: ${errorMessage}`)

    // 尝试记录更多调试信息
    if (__DEV__) {
      console.error('详细错误信息:', error)
      console.error('当前页面URL:', isPageValid() ? page.url() : '页面已关闭')
    }

    throw error
  }
}

/**
 * 切换到指定账号
 */
export async function switchToAccount(account: AccountInfo): Promise<boolean> {
  return retryOperation(async () => {
    spinner.start(`正在切换账号: ${account.display}...`)

    // 验证页面状态
    if (!isPageValid())
      throw new Error('页面已关闭或无效')

    if (!(await openSwitchAccountDialog()))
      throw new Error('无法打开切换账号弹窗')

    await sleep(500)

    // 点击选中的账号
    const clicked = await page.evaluate((sel, index) => {
      const selectedItem = document.querySelectorAll(sel)[index] as HTMLElement | undefined
      if (!selectedItem)
        return false
      selectedItem.click()
      return true
    }, SEL.accountItem, account.index)
    if (!clicked)
      throw new Error(`未找到账号 ${account.display}`)

    // 切换后页面会重新加载（约 5~10 秒），以侧边栏显示的账号名为准
    const switched = await waitFor(async () => {
      if (!isPageValid() || !getUrlToken(page.url()))
        return false
      return page.evaluate((sel, name) => (document.querySelector(sel)?.textContent || '').includes(name), SEL.accountName, account.name).catch(() => false)
    }, 30 * 1000, 500)
    if (!switched)
      throw new Error('切换账号超时')

    spinner.succeed(`账号切换成功: ${green(account.display)}`)
    return true
  }, `切换到账号 ${account.display}`, 2, 3000).catch((error) => {
    spinner.fail(`切换账号失败: ${(error as { message: string })?.message}`)
    return false
  })
}

/**
 * 跳转到版本管理页面，并等待版本信息渲染完成
 */
export async function jumpToVersions() {
  try {
    spinner.start('正在跳转到版本管理页面...')

    // 验证页面是否仍然打开
    if (!isPageValid())
      throw new Error('页面已关闭，无法跳转到版本管理')

    const token = await getToken()
    await safeGoto(`${VERSION_MANAGE_URL}?token=${token}&lang=zh_CN`, '跳转到版本管理页面')

    // 验证页面是否成功跳转
    if (!page.url().includes('wacodepage'))
      throw new Error('页面跳转失败')

    // 版本信息由接口异步渲染，通常需要 5~10 秒
    const rendered = await waitFor(async () => {
      if (!isPageValid())
        return false
      return page.evaluate(sel => document.querySelectorAll(sel).length > 0, SEL.devLog).catch(() => false)
    }, 45 * 1000, 500)
    if (!rendered)
      spinner.warn('版本信息加载较慢，继续执行...')

    spinner.succeed('跳转到版本管理页面成功')
  }
  catch (error) {
    const errorMessage = (error as { message: string })?.message || '未知错误'
    spinner.fail(`跳转到版本管理页面失败: ${errorMessage}`)
    throw error
  }
}

/**
 * 读取审核版本区块的信息（版本号 / 状态），没有审核版本时返回 null
 */
async function getReviewVersionInfo(): Promise<ReviewVersionInfo> {
  if (!isPageValid())
    return null
  return page.evaluate((sel) => {
    const box = document.querySelector(sel)
    const log = box?.querySelector('.code_version_log')
    if (!box || !log)
      return null

    const items = Array.from(log.querySelectorAll('.code_version_log_hd .simple_preview_item'))
    let version = ''
    for (const item of items) {
      if (item.querySelector('.simple_preview_label')?.textContent?.includes('版本号')) {
        version = (item.querySelector('.simple_preview_value')?.textContent || '').trim().split('\n')[0].trim()
        break
      }
    }

    // 状态优先取状态标签，其次取「版本号」旁第二个 <p>
    const statusTag = log.querySelector('.code_version_log_hd .status_tag')?.textContent?.trim()
    const status = statusTag || items[0]?.querySelectorAll('p')[1]?.textContent?.trim() || '未知状态'
    return { version, status }
  }, SEL.reviewBox).catch(() => null)
}

/**
 * 获取「提交审核」按钮，优先选择体验版所在的版本
 */
async function getSubmitReviewButton(): Promise<ElementHandle<Element> | null> {
  await page.waitForSelector(SEL.devLog, { timeout: 30000 })
  const codeVersions = await page.$$(SEL.devLog)
  let target: ElementHandle<Element> | undefined = codeVersions[0]

  // 优先选择体验版进行提交审核
  for (const item of codeVersions) {
    const hasExpVersionTag = await item.evaluate(el => el.querySelector('.js_show_exp_version') !== null)
    if (!hasExpVersionTag)
      continue

    target = item
    const expVersionInfo = await item.evaluate((el) => {
      const versionElements = el.querySelectorAll('.simple_preview_item')
      for (const element of versionElements) {
        const label = element.querySelector('.simple_preview_label')
        if (label?.textContent?.includes('版本号'))
          return (element.querySelector('.simple_preview_value')?.textContent || '').trim().split('\n')[0].trim()
      }
      return ''
    })
    if (expVersionInfo)
      spinner.info(`选择体验版进行提审: ${green(expVersionInfo)} (${blue('体验版')})`)
    break
  }

  if (!target)
    return null

  // 按钮组里还有下拉箭头按钮，只选文字为「提交审核」的那个
  const buttons = await target.$$('.code_version_log_ft button.weui-desktop-btn_primary')
  for (const button of buttons) {
    const text = await button.evaluate(btn => btn.textContent || '')
    if (text.includes('提交审核'))
      return button
  }
  return buttons[0] ?? null
}

/**
 * 等待提审表单页在新标签页打开
 *
 * 点击「下一步」后，微信可能依次弹出「代码审核进行安全测试提醒」「接口未配置在app.json中且无权限」
 * 等确认框（每个都要加载几秒才出现），确认后才会打开表单页。
 *
 * 只接受本次新打开的标签页：批量处理时上一个账号可能残留旧的表单标签页，
 * 不能按 URL 匹配到它，否则会切到一个早已不是表单的页面。
 */
async function waitForSubmitPage(knownPages: Set<Page>, timeoutMs = 90 * 1000): Promise<Page> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    if (!isPageValid())
      break

    const pages = await browser.pages()
    // 个别情况下表单页会在当前标签页内直接打开
    const submitPage = page.url().includes(SUBMIT_PAGE_URL_KEY)
      ? page
      : pages.find(item => item.url().includes(SUBMIT_PAGE_URL_KEY) && !knownPages.has(item))
    if (submitPage) {
      // 新标签页可能处于后台，切到前台以保证页面正常渲染
      await submitPage.bringToFront().catch(() => {})
      // 等表单真正渲染出来（加载慢时可能需要十几秒）
      const rendered = await waitFor(async () => {
        if (submitPage.isClosed())
          return false
        return submitPage.evaluate(() => !!document.querySelector('.btn_primary')).catch(() => false)
      }, 60 * 1000, 1000)
      if (!rendered)
        throw new Error('提审表单页加载失败（未出现提交按钮）')
      return submitPage
    }

    // 代码审核进行安全测试提醒 -> 继续提交
    if (await clickDialogButton(['继续提交'], '代码审核进行安全测试提醒')) {
      spinner.info('已确认「代码审核进行安全测试提醒」')
      await sleep(1000)
      continue
    }

    // 接口未配置在app.json文件中且无权限 -> 勾选协议后继续提交
    const handled = await page.evaluate(() => {
      const isVisible = (el: Element) => (el as HTMLElement).offsetParent !== null
      const dialog = [...document.querySelectorAll('.weui-desktop-dialog')].find(d => isVisible(d) && (d.textContent || '').includes('接口未配置在app.json'))
      if (!dialog)
        return false
      const checkbox = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')
      if (checkbox && !checkbox.checked) {
        ;(checkbox.closest('label') as HTMLElement | null)?.click()
        return true
      }
      const btn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(b => (b.textContent || '').includes('继续提交'))
      if (btn && !btn.disabled) {
        btn.click()
        return true
      }
      return false
    }).catch(() => false)
    if (handled) {
      spinner.info('已确认「接口未配置在app.json文件中且无权限」')
      await sleep(1000)
      continue
    }

    await sleep(1000)
  }
  throw new Error('获取提交审核页面失败')
}

/**
 * 跳转确认提交审核界面
 */
export async function jumpToConfirmPage() {
  let submitReviewBtn = await getSubmitReviewButton()
  if (!submitReviewBtn) {
    spinner.fail('未找到提交审核按钮')
    throw new Error('未找到提交审核按钮')
  }

  const isSubmitReviewBtnDisabled = await submitReviewBtn.evaluate(btn => btn.classList.contains('weui-desktop-btn_disabled'))

  // 判断是否有提交审核中的版本
  const reviewVersion = await getReviewVersionInfo()
  if (reviewVersion && !options.forceSubmit) {
    spinner.stop()
    const result: prompts.Answers<'forceSubmit'> = await prompts([
      {
        type: 'confirm',
        name: 'forceSubmit',
        message: `当前已存在审核版本 ${reviewVersion.version}（${reviewVersion.status}），是否继续强制提交审核？`,
        initial: false,
      },
    ], {
      onCancel,
    })
    if (!result.forceSubmit) {
      spinner.info('用户取消提审操作')
      throw new Error('用户取消提审')
    }
    else {
      spinner.start()
    }
  }

  if (isSubmitReviewBtnDisabled) {
    // 按钮禁用时需要先撤回审核：点击下拉中的「撤回审核」并确认
    await page.evaluate(() => {
      const items = [...document.querySelectorAll('.mod_default_box.code_version_test .weui-desktop-dropdown__list-ele__text')]
      const el = items.find(item => item.textContent?.includes('撤回')) as HTMLElement | undefined
      el?.click()
    })
    const confirmed = await waitFor(async () => clickDialogButton(['确定', '确认']), 10 * 1000, 500)
    if (!confirmed)
      throw new Error('撤回审核失败：未找到确认弹窗')

    spinner.info('已撤回之前的审核版本')
    await sleep(2000)
    submitReviewBtn = await getSubmitReviewButton()
    if (!submitReviewBtn)
      throw new Error('未找到提交审核按钮')
  }

  // 记录已有标签页，之后只把「新开」的标签页当作提审表单页
  const knownPages = new Set(await browser.pages())
  await page.bringToFront().catch(() => {})

  // 用 DOM click：ElementHandle.click() 依赖渲染帧做可视性检测，页面不可见时会挂起
  await submitReviewBtn.evaluate(btn => (btn as HTMLElement).click())
  spinner.start('正在提交审核中...')

  // 须知弹窗会先显示「加载中」约 10 秒，之后才出现复选框和「下一步」
  const agreeCheckbox = await page.waitForSelector('.weui-desktop-icon-checkbox', { visible: true, timeout: 60 * 1000 })
  const nextStepBtn = await page.waitForSelector('.code_submit_dialog .weui-desktop-btn.weui-desktop-btn_primary', { visible: true, timeout: 30 * 1000 })
  if (!agreeCheckbox || !nextStepBtn)
    throw new Error('未找到「已阅读并了解平台审核规则」须知弹窗')
  await agreeCheckbox.evaluate(el => (el as HTMLElement).click())
  await sleep(300)
  await nextStepBtn.evaluate(btn => (btn as HTMLElement).click())

  // 等待提审表单页在新标签页打开（中途自动处理各类确认弹窗）
  const submitPage = await waitForSubmitPage(knownPages)

  // 保留版本管理页（提审完成后还要用它继续下一个账号），切换到提审表单页
  if (submitPage === page) {
    // 表单在当前标签页内打开：另开一个标签页，作为之后返回版本管理页的载体
    originPage = await browser.newPage()
    void originPage.setViewport(VIEWPORT)
  }
  else {
    originPage = page
  }
  submitFormPage = submitPage
  page = submitPage
  void page.setViewport(VIEWPORT)
}

/**
 * 提审结束后：关闭表单标签页，切回版本管理页
 */
async function returnFromSubmitPage(): Promise<void> {
  // 表单页 URL 中带有 token，可供新开的空白标签页导航使用
  const token = isPageValid() ? getUrlToken(page.url()) : null
  if (submitFormPage && !submitFormPage.isClosed())
    await submitFormPage.close().catch(() => {})
  if (originPage && !originPage.isClosed())
    page = originPage
  originPage = null
  submitFormPage = null
  if (!isPageValid())
    throw new Error('版本管理页面已关闭')
  await page.bringToFront().catch(() => {})
  // 表单在当前标签页内打开时，originPage 是新开的空白页，需要导航到版本管理页
  if (!getUrlToken(page.url()) && token)
    await safeGoto(`${VERSION_MANAGE_URL}?token=${token}&lang=zh_CN`, '打开版本管理页面')
}

/**
 * 去提交审核
 */
export async function toSubmitAudit() {
  const submitBtn = await page.waitForSelector('.btn_primary', { visible: true, timeout: 30 * 1000 })
  if (!submitBtn)
    throw new Error('获取提交审核按钮失败')
  await sleep(500)
  // 用 DOM click 代替 ElementHandle.click()：后者点击前依赖渲染帧做可视性检测，页面不可见时会挂起
  await submitBtn.evaluate(btn => (btn as HTMLElement).click())

  // 可能出现「确认提交审核」等二次确认弹窗，出现则自动确认
  const success = await waitFor(async () => {
    if (await page.evaluate(() => !!document.querySelector('.msg_icon_wrp .icon_msg.success')).catch(() => false))
      return true
    if (await clickDialogButton(['继续提交']))
      spinner.info('已确认提交提示')
    return false
  }, 60 * 1000, 1000)
  if (!success)
    throw new Error('提交审核失败：未检测到「已提交审核」')

  const msg = await page.evaluate(() => document.querySelector('.msg_content')?.textContent || '')
  if (!msg.includes('已提交审核'))
    throw new Error(`提交审核失败: ${msg}`)

  spinner.succeed('提交审核成功')
}

/**
 * 检查审核版本状态
 */
export async function checkReviewStatus(): Promise<ReviewVersionInfo> {
  try {
    spinner.start('正在检查审核版本状态...')
    const info = await getReviewVersionInfo()
    if (!info)
      spinner.info('当前没有审核版本')
    else
      spinner.succeed('审核版本检查完成')
    return info
  }
  catch (error) {
    spinner.fail(`检查审核版本状态失败: ${(error as { message: string })?.message}`)
    return null
  }
}

/**
 * 在扫码验证弹窗中查找二维码图片
 *
 * 二维码由微前端（wujie）渲染在 shadow DOM 中，普通选择器无法穿透，需要递归查找
 */
async function findReleaseQrCode(): Promise<{ x: number, y: number, width: number, height: number } | null> {
  if (!isPageValid())
    return null
  return page.evaluate(() => {
    const collect = (root: Node, out: HTMLElement[]) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT)
      let node = walker.nextNode() as Element | null
      while (node) {
        if (node instanceof HTMLImageElement || node instanceof HTMLCanvasElement)
          out.push(node)
        if (node.shadowRoot)
          collect(node.shadowRoot, out)
        node = walker.nextNode() as Element | null
      }
      return out
    }

    const containers = [...document.querySelectorAll('#qrcheck-caas-dialog, .qrcheck_dialog_simple, .weui-desktop-dialog__wrp')]
      .filter(el => getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0)

    const candidates: HTMLElement[] = []
    for (const container of containers)
      collect(container, candidates)

    const isQrLike = (el: HTMLElement) => {
      if (el instanceof HTMLCanvasElement)
        return true
      const img = el as HTMLImageElement
      if (img.naturalWidth < 100 || img.naturalHeight < 100)
        return false
      // 优先选择二维码区域的图片，避免误选 logo 等小图
      return /qr|code/i.test(el.className + el.parentElement?.className) || img.naturalWidth >= 160
    }

    const target = candidates.find(el => /qr|code/i.test(el.className + el.parentElement?.className)) || candidates.find(isQrLike)
    if (!target)
      return null
    const rect = target.getBoundingClientRect()
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
  }).catch(() => null)
}

/**
 * 去发布
 */
export async function toRelease() {
  const info = await getReviewVersionInfo()
  if (!info)
    throw new Error('当前没有审核版本')
  if (!info.status.includes('审核通过')) {
    spinner.fail(info.status)
    throw new Error(info.status)
  }
  spinner.info(`审核版本 ${info.version} ${green(info.status)}`)

  // 点击审核版本区块中的「发布」按钮
  const clicked = await page.evaluate((sel) => {
    const box = document.querySelector(sel)
    const buttons = [...(box?.querySelectorAll<HTMLButtonElement>('.code_version_log_ft button') || [])]
    // 必须明确是「发布」按钮，避免误点「撤回审核」等其它主按钮
    const btn = buttons.find(b => (b.textContent || '').includes('发布') && !(b.textContent || '').includes('撤'))
    if (!btn)
      return false
    btn.click()
    return true
  }, SEL.reviewBox)
  if (!clicked)
    throw new Error('未找到发布按钮')

  // 确认发布
  const confirmed = await waitFor(async () => clickDialogButton(['确定', '确认', '发布']), 10 * 1000, 500)
  if (!confirmed)
    spinner.warn('未找到发布确认弹窗，继续尝试获取二维码')

  // 等待扫码验证弹窗中的二维码出现
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {})
  const found = await waitFor(async () => !!(await findReleaseQrCode()), 60 * 1000, 1000)
  const rect = found ? await findReleaseQrCode() : null
  if (!rect)
    throw new Error('获取发布二维码失败')

  const releaseCodeImagePath = pathResolve('../cache/release.png')
  // captureBeyondViewport 会改变视口并使固定定位的弹窗位移，导致裁剪区域错位
  await page.screenshot({ path: releaseCodeImagePath, type: 'png', clip: rect, captureBeyondViewport: false })

  spinner.clear()
  console.clear()
  spinner.succeed(yellow('请使用微信扫描二维码发布'))
  let scanCode = await showQrCodeToTerminal(releaseCodeImagePath).catch(() => null)
  if (!scanCode) {
    // 单张图片识别失败时，退回整个弹窗区域再试一次
    const dialogRect = await page.evaluate(() => {
      const dialog = [...document.querySelectorAll('#qrcheck-caas-dialog .weui-desktop-dialog, .qrcheck_dialog_simple .weui-desktop-dialog')]
        .find(el => getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0)
      if (!dialog)
        return null
      const r = dialog.getBoundingClientRect()
      return { x: r.x, y: r.y, width: r.width, height: r.height }
    }).catch(() => null)
    if (dialogRect) {
      await page.screenshot({ path: releaseCodeImagePath, type: 'png', clip: dialogRect, captureBeyondViewport: false })
      scanCode = await showQrCodeToTerminal(releaseCodeImagePath).catch(() => null)
    }
  }
  if (!scanCode)
    throw new Error('发布二维码识别失败，请重新运行')
  console.log(scanCode)

  // 扫码确认后，审核版本区块会消失
  const released = await waitFor(async () => {
    if (!isPageValid())
      return false
    return page.evaluate((sel) => {
      const box = document.querySelector(sel)
      if (!box)
        return true
      return !box.querySelector('.code_version_log') || /已发布|发布成功/.test(box.textContent || '')
    }, SEL.reviewBox).catch(() => false)
  }, 10 * 60 * 1000, 1000)
  if (!released)
    throw new Error(`发布未完成（等待超时），当前审核版本状态: ${(await getReviewVersionInfo())?.status || '未知'}`)

  spinner.succeed('发布成功')
}

/**
 * 返回版本管理页面，为下一个账号做准备
 */
async function backToVersions() {
  await retryOperation(async () => {
    if (!isPageValid())
      throw new Error('页面已关闭')

    const token = await getToken()
    await safeGoto(`${VERSION_MANAGE_URL}?token=${token}&lang=zh_CN`, '返回版本管理页面')
  }, '返回版本管理页面', 2, 2000)
}

/**
 * 对单个账号执行操作
 */
async function performOperationForAccount(account: AccountInfo, actionType: ACTION): Promise<boolean | ReviewVersionInfo> {
  try {
    spinner.info(`开始处理账号: ${green(account.display)}`)

    // 验证页面状态
    if (!isPageValid())
      throw new Error('页面已关闭或无效，无法继续操作')

    await jumpToVersions()

    // 第一个为当前账户，无需切换
    if (account.index > 0) {
      const switchSuccess = await switchToAccount(account)
      if (!switchSuccess) {
        spinner.warn(`切换到账号 ${account.display} 失败，跳过该账号`)
        return false
      }
      await jumpToVersions()
    }

    let result: boolean | ReviewVersionInfo = true

    if (actionType === ACTION.REVIEW) {
      await jumpToConfirmPage()
      await toSubmitAudit()
      // 关闭提审表单标签页，切回版本管理页，避免残留旧标签页影响下一个账号
      await returnFromSubmitPage()
      spinner.succeed(`✅ 账号 ${green(account.display)} 提审操作完成`)
    }
    else if (actionType === ACTION.RELEASE) {
      await toRelease()
      spinner.succeed(`✅ 账号 ${green(account.display)} 发布操作完成`)
    }
    else if (actionType === ACTION.INSPECT) {
      result = await checkReviewStatus()
      spinner.succeed(`✅ 账号 ${green(account.display)} 自检操作完成`)
    }

    // 跳转回版本管理页面，为下一个账号做准备
    await backToVersions()

    return result
  }
  catch (error) {
    const errorMessage = (error as { message: string })?.message || '未知错误'

    // 提审中途失败时，关闭残留的表单标签页并切回版本管理页
    await returnFromSubmitPage().catch(() => {})

    if (errorMessage.includes('用户取消')) {
      spinner.warn(`账号 ${account.display} 操作被用户取消`)
      return false
    }

    spinner.fail(`账号 ${account.display} 操作失败: ${errorMessage}`)

    // 尝试记录更多调试信息
    if (__DEV__) {
      console.error('详细错误信息:', error)
      console.error('当前页面URL:', isPageValid() ? page.url() : '页面已关闭')
    }

    return false
  }
}

export default async function weixinRobot(opts: InputOptions) {
  options = opts
  try {
    // 1. 登录
    await getLoginScanCode()
    await jumpToVersions()

    // 2. 获取所有可用账号
    const allAccounts = await getAllAvailableAccounts()

    if (allAccounts.length === 0) {
      spinner.fail('未找到任何可用账号')
      process.exit(1)
    }

    // 3. 让用户选择要操作的账号（多选）
    spinner.stop()
    const actionText = options.action === ACTION.REVIEW ? '提审' : options.action === ACTION.RELEASE ? '发布' : '自检'
    const selectedAccounts: prompts.Answers<'accounts'> = await prompts([
      {
        type: 'multiselect',
        name: 'accounts',
        message: `请选择要进行${actionText}操作的账号 (使用空格键选择/取消选择，回车确认):`,
        choices: allAccounts.map(account => ({
          title: blue(account.display),
          description: account.email ? `邮箱: ${account.email}` : '',
          value: account.index,
        })),
        min: 1, // 至少选择一个账号
        hint: '- 使用方向键移动, 空格键选择/取消选择, 回车确认',
      },
    ], {
      onCancel,
    })

    if (!selectedAccounts.accounts || (selectedAccounts.accounts as number[]).length === 0) {
      spinner.info('未选择任何账号，程序退出')
      process.exit(0)
    }

    // 4. 获取选中的账号信息
    const selectedAccountInfos = allAccounts.filter(account =>
      (selectedAccounts.accounts as number[]).includes(account.index),
    )

    // 5. 确认操作
    const confirmResult: prompts.Answers<'confirm'> = await prompts([
      {
        type: 'confirm',
        name: 'confirm',
        message: `确认对以下 ${selectedAccountInfos.length} 个账号执行${actionText}操作吗？\n${selectedAccountInfos.map(acc => `  • ${acc.display}`).join('\n')}`,
        initial: true,
      },
    ], {
      onCancel,
    })

    if (!confirmResult.confirm) {
      spinner.info('操作已取消，程序退出')
      process.exit(0)
    }

    // 6. 按顺序执行操作
    spinner.info(`开始批量${actionText}操作，共 ${selectedAccountInfos.length} 个账号`)

    const results = {
      success: [] as AccountInfo[],
      failed: [] as AccountInfo[],
      skipped: [] as AccountInfo[],
      inspectResults: [] as Array<{ account: AccountInfo, version: string, status: string }>,
    }

    for (let i = 0; i < selectedAccountInfos.length; i++) {
      const account = selectedAccountInfos[i]
      spinner.info(`正在处理第 ${i + 1}/${selectedAccountInfos.length} 个账号...`)

      try {
        const result = await performOperationForAccount(account, options.action)

        if (options.action === ACTION.INSPECT) {
          // 自检模式的特殊处理
          if (result && typeof result === 'object') {
            results.inspectResults.push({
              account,
              version: result.version,
              status: result.status,
            })
            results.success.push(account)
          }
          else if (result === null) {
            // 没有审核版本，也算成功
            results.inspectResults.push({
              account,
              version: '无',
              status: '无审核版本',
            })
            results.success.push(account)
          }
          else {
            results.failed.push(account)
          }
        }
        else {
          // 提审和发布模式的处理
          if (result === true)
            results.success.push(account)
          else
            results.failed.push(account)
        }
      }
      catch (error) {
        const errorMessage = (error as { message: string })?.message || '未知错误'

        if (errorMessage.includes('用户取消')) {
          // 用户取消了当前账号的操作，询问是否继续处理其他账号
          spinner.stop()
          const continueResult: prompts.Answers<'continue'> = await prompts([
            {
              type: 'confirm',
              name: 'continue',
              message: `账号 ${account.display} 操作被取消，是否继续处理剩余的 ${selectedAccountInfos.length - i - 1} 个账号？`,
              initial: true,
            },
          ], {
            onCancel,
          })

          if (!continueResult.continue) {
            results.skipped.push(...selectedAccountInfos.slice(i))
            break
          }
          else {
            results.failed.push(account)
            continue
          }
        }
        else {
          spinner.fail(`账号 ${account.display} 处理失败: ${errorMessage}`)
          results.failed.push(account)

          // 如果还有剩余账号，询问是否继续
          if (i < selectedAccountInfos.length - 1) {
            spinner.stop()
            const continueResult: prompts.Answers<'continue'> = await prompts([
              {
                type: 'confirm',
                name: 'continue',
                message: `是否继续处理剩余的 ${selectedAccountInfos.length - i - 1} 个账号？`,
                initial: true,
              },
            ], {
              onCancel,
            })

            if (!continueResult.continue) {
              results.skipped.push(...selectedAccountInfos.slice(i + 1))
              break
            }
          }
        }
      }
    }

    // 7. 显示操作结果汇总
    spinner.stop()
    console.log(`\n${'='.repeat(50)}`)
    console.log(`📊 批量${actionText}操作完成！`)
    console.log('='.repeat(50))

    if (options.action === ACTION.INSPECT && results.inspectResults.length > 0) {
      console.log(`\n🔍 自检结果 (${results.inspectResults.length}个):`)
      results.inspectResults.forEach((item) => {
        const statusColor = item.status === '审核通过待发布'
          ? green
          : item.status === '审核中'
            ? yellow
            : item.status === '审核不通过' ? red : blue
        console.log(`  • ${blue(item.account.display)}`)
        console.log(`    版本号: ${item.version}`)
        console.log(`    状态: ${statusColor(item.status)}`)
        console.log('')
      })
    }
    else {
      if (results.success.length > 0) {
        console.log(`\n✅ 成功 (${results.success.length}个):`)
        results.success.forEach((account) => {
          console.log(`  • ${green(account.display)}`)
        })
      }

      if (results.failed.length > 0) {
        console.log(`\n❌ 失败 (${results.failed.length}个):`)
        results.failed.forEach((account) => {
          console.log(`  • ${red(account.display)}`)
        })
      }

      if (results.skipped.length > 0) {
        console.log(`\n⏭️  跳过 (${results.skipped.length}个):`)
        results.skipped.forEach((account) => {
          console.log(`  • ${yellow(account.display)}`)
        })
      }
    }

    console.log(`\n${'='.repeat(50)}`)
    console.log('感谢使用！')

    process.exit(0)
  }
  catch (err) {
    if (__DEV__) {
      console.error(err)
      return
    }
    process.exit(1)
  }
}
