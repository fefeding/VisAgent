#!/usr/bin/env node
'use strict';
/**
 * 编译 VisAgent 桌面客户端。
 * 用法: node scripts/electron-build.js [--platform=win|mac|linux|all]
 */
const { execFileSync } = require('child_process');
const path = require('path');

const projectRoot = path.resolve(__dirname, '..');

// 国内本地构建镜像，仅本地启用；CI 用官方源
if (!process.env.CI) {
  process.env.ELECTRON_MIRROR ||= 'https://npmmirror.com/mirrors/electron/';
  process.env.ELECTRON_BUILDER_BINARIES_MIRROR ||= 'https://npmmirror.com/mirrors/electron-builder-binaries/';
}

const platformArg = process.argv.find((a) => a.startsWith('--platform='))?.split('=')[1];
const current = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux';
const targetPlatform = platformArg || current;

// macOS 原生模块编译需要 SDK 里的 libc++ 头文件
if (process.platform === 'darwin') {
  try {
    const sdkPath = execFileSync('xcrun', ['--show-sdk-path'], { encoding: 'utf-8' }).trim();
    process.env.CXXFLAGS = `${process.env.CXXFLAGS || ''} -stdlib=libc++ -isystem ${sdkPath}/usr/include/c++/v1`;
    console.log(`macOS SDK C++ include: ${sdkPath}/usr/include/c++/v1`);
  } catch { /* ignore */ }
}

async function main() {
  console.log('\n1. Building web and server...');
  execFileSync(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', ['build'], { stdio: 'inherit', cwd: projectRoot });

  console.log('\n2. Rebuilding native modules for Electron ABI...');
  try {
    const electronVersion = require('electron/package.json').version;
    const { rebuild } = require('@electron/rebuild');
    await rebuild({
      buildPath: projectRoot,
      projectRootPath: projectRoot,
      electronVersion,
      arch: process.arch,
      platform: process.platform,
      force: true,
      // 原生二进制实际在这些包里，nut-js 只是聚合层；只写 nut-js 会重建 0 个模块。
      onlyModules: [
        '@nut-tree-fork/libnut-darwin',
        '@nut-tree-fork/libnut-win32',
        '@nut-tree-fork/libnut-linux',
        '@nut-tree-fork/node-mac-permissions',
      ],
      headerURL: 'https://electronjs.org/headers',
    });
    console.log('  ✓ native modules rebuilt');
  } catch (err) {
    // 原生模块 ABI 不匹配会让桌面控制完全失效，必须让构建失败而不是静默通过
    throw new Error(`native module rebuild failed: ${err.message}`);
  }

  console.log('\n3. Packaging Electron app...');
  const builder = require('electron-builder');
  const config = require(path.join(projectRoot, 'electron-builder.json'));
  if (process.env.CI && config.mac) config.mac.identity = '-';

  const platformMap = {
    mac: builder.Platform.MAC.createTarget(),
    win: builder.Platform.WINDOWS.createTarget(),
    linux: builder.Platform.LINUX.createTarget(),
  };
  let targets;
  if (targetPlatform === 'all') {
    targets = Object.values(platformMap).reduce((acc, t) => ({ ...acc, ...t }), {});
  } else if (platformMap[targetPlatform]) {
    targets = platformMap[targetPlatform];
  } else {
    throw new Error(`未知平台: ${targetPlatform}`);
  }

  await builder.build({
    targets,
    config: { ...config, npmRebuild: false },
    projectDir: projectRoot,
    publish: 'never',
  });

  console.log('\n构建完成，输出在 release/ 目录。');
}

main().catch((err) => {
  console.error('[VisAgent] build failed:', err);
  process.exit(1);
});
