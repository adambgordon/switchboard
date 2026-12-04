const { execFileSync } = require('node:child_process')
const { mkdirSync, copyFileSync } = require('node:fs')
const { join } = require('node:path')

// A separate sender gives Notification Center a sealed bundle while the main executable keeps
// the identity Chromium uses for its Safe Storage keychain item.
module.exports = ({ appOutDir, packager, electronPlatformName }) => {
  if (electronPlatformName !== 'darwin') return
  const root = join(__dirname, '..')
  const parentName = packager.appInfo.productFilename
  const contents = join(appOutDir, parentName + '.app', 'Contents')
  const parentPlist = join(contents, 'Info.plist')
  const info = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', parentPlist]))
  const parentId = info.CFBundleIdentifier
  const senderId = parentId + '.notification-sender'
  const senderName = parentName + ' Notifications'
  const sender = join(contents, 'Helpers', senderName + '.app')
  const bundle = join(sender, 'Contents')
  const executable = join(bundle, 'MacOS', senderName)
  const scheme = (value) => ({ CFBundleURLName: value, CFBundleTypeRole: 'Viewer', CFBundleURLSchemes: [value] })
  const urls = info.CFBundleURLTypes || []
  if (!urls.some((entry) => entry.CFBundleURLSchemes.includes(parentId + '.notification'))) {
    const operation = info.CFBundleURLTypes ? '-replace' : '-insert'
    execFileSync('/usr/bin/plutil', [operation, 'CFBundleURLTypes', '-json',
      JSON.stringify([...urls, scheme(parentId + '.notification')]), parentPlist])
  }
  mkdirSync(join(bundle, 'MacOS'), { recursive: true })
  mkdirSync(join(bundle, 'Resources'), { recursive: true })
  copyFileSync(join(root, 'build/icon.icns'), join(bundle, 'Resources', 'AppIcon.icns'))
  const metadata = {
    CFBundleIdentifier: senderId,
    CFBundleName: senderName,
    CFBundleDisplayName: senderName,
    CFBundleExecutable: senderName,
    CFBundleIconFile: 'AppIcon.icns',
    CFBundlePackageType: 'APPL',
    CFBundleInfoDictionaryVersion: '6.0',
    CFBundleVersion: info.CFBundleVersion,
    CFBundleShortVersionString: info.CFBundleShortVersionString,
    CFBundleURLTypes: [scheme(senderId)],
    LSMinimumSystemVersion: info.LSMinimumSystemVersion,
    LSUIElement: true,
    NSPrincipalClass: 'NSApplication',
    ParentIdentifier: parentId,
    ParentBundleName: parentName + '.app'
  }
  execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', join(bundle, 'Info.plist'), '-'],
    { input: JSON.stringify(metadata) })
  execFileSync('/usr/bin/xcrun', ['clang', '-fobjc-arc', '-fblocks', '-Os', '-Wall', '-Werror',
    '-arch', 'arm64', '-arch', 'x86_64', '-mmacosx-version-min=' + info.LSMinimumSystemVersion,
    '-framework', 'AppKit', '-framework', 'UserNotifications', '-framework', 'Foundation',
    join(root, 'native/notifications/main.m'), join(root, 'native/notifications/transport.m'),
    '-o', executable], { stdio: 'inherit' })
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--identifier', senderId,
    '--timestamp=none', sender], { stdio: 'inherit' })
  execFileSync('/usr/bin/codesign', ['--verify', '--all-architectures', '--strict', sender])
}
