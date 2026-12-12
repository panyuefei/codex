#!/usr/bin/env node
/**
 * A/B 测试自动化工具
 * 对比两个版本的 agentic 输出差异
 * 
 * 用法:
 *   node bin/ab-test.mjs --input <brief文件> --output-dir <输出目录> [选项]
 * 
 * 选项:
 *   --input, -i          输入brief文件路径
 *   --output-dir, -o     输出目录
 *   --version-a, -a      A版本模块路径 (默认: 当前版本)
 *   --version-b, -b      B版本模块路径
 *   --mode, -m           运行模式 (fast/standard/deep)
 *   --compare-metrics     比较指标
 *   --parallel           并行运行A和B版本
 * 
 * 示例:
 *   node bin/ab-test.mjs -i brief.txt -o ./ab-results -m fast
 *   node bin/ab-test.mjs -i brief.txt -o ./ab-results -a ./old-version -b ./new-version
 */

import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdir, readdir, stat } from 'node:fs/promises';
import { existsSync, createWriteStream } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, '..');

// ============================================================
// CLI 参数解析
// ============================================================

function parseArgs(args) {
  const config = {
    input: null,
    outputDir: null,
    versionA: PROJECT_ROOT,
    versionB: PROJECT_ROOT,
    mode: 'fast',
    compareMetrics: true,
    parallel: true,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    switch (arg) {
      case '--input':
      case '-i':
        config.input = args[++i];
        break;
      case '--output-dir':
      case '-o':
        config.outputDir = args[++i];
        break;
      case '--version-a':
      case '-a':
        config.versionA = args[++i];
        break;
      case '--version-b':
      case '-b':
        config.versionB = args[++i];
        break;
      case '--mode':
      case '-m':
        config.mode = args[++i];
        break;
      case '--compare-metrics':
        config.compareMetrics = true;
        break;
      case '--parallel':
        config.parallel = true;
        break;
      case '--sequential':
        config.parallel = false;
        break;
      case '--help':
      case '-h':
        showHelp();
        process.exit(0);
    }
  }

  return config;
}

function showHelp() {
  console.log(`
A/B 测试自动化工具
用法:
  node bin/ab-test.mjs --input <brief文件> --output-dir <输出目录> [选项]

选项:
  --input, -i          输入brief文件路径 (必需)
  --output-dir, -o     输出目录 (必需)
  --version-a, -a      A版本模块路径 (默认: 当前版本)
  --version-b, -b      B版本模块路径 (默认: 当前版本)
  --mode, -m           运行模式 (fast/standard/deep, 默认: fast)
  --compare-metrics    比较输出指标 (默认: true)
  --parallel           并行运行A和B版本 (默认: true)
  --sequential         串行运行A和B版本

示例:
  node bin/ab-test.mjs -i brief.txt -o ./ab-results -m fast
  node bin/ab-test.mjs -i brief.txt -o ./ab-results -a ./old -b ./new
`);
}

// ============================================================
// 执行版本
// ============================================================

async function runVersion(versionPath, briefContent, mode, runId) {
  const versionDir = versionPath;
  const runDir = join(versionDir, 'runs', runId);
  
  // 确保运行目录存在
  await mkdir(runDir, { recursive: true });
  
  // 写入 brief 文件
  const briefPath = join(runDir, 'brief.txt');
  await writeFile(briefPath, briefContent);
  
  // 写入初始 status.json
  const statusPath = join(runDir, 'status.json');
  await writeFile(statusPath, JSON.stringify({
    run_id: runId,
    mode,
    current_stage: 'chief_editor',
    created_at: new Date().toISOString(),
  }, null, 2));

  console.log(`  📂 版本运行目录: ${runDir}`);
  
  return new Promise((resolve, reject) => {
    // 尝试运行主编模块
    const binPath = join(versionDir, 'bin/draft.mjs');
    
    if (!existsSync(binPath)) {
      reject(new Error(`版本不存在: ${binPath}`));
      return;
    }
    
    const child = spawn('node', [binPath, runId, '--mode', mode], {
      cwd: versionDir,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    
    let stdout = '';
    let stderr = '';
    
    child.stdout.on('data', (data) => {
      stdout += data.toString();
    });
    
    child.stderr.on('data', (data) => {
      stderr += data.toString();
    });
    
    child.on('close', (code) => {
      resolve({
        exitCode: code,
        stdout,
        stderr,
        runDir,
      });
    });
    
    child.on('error', reject);
    
    // 60秒超时
    setTimeout(() => {
      child.kill();
      reject(new Error('执行超时'));
    }, 60000);
  });
}

// ============================================================
// 输出比较
// ============================================================

async function compareOutputs(outputA, outputB) {
  const results = {
    a: { exitCode: outputA.exitCode, stdoutLength: outputA.stdout.length, stderrLength: outputA.stderr.length },
    b: { exitCode: outputB.exitCode, stdoutLength: outputB.stdout.length, stderrLength: outputB.stderr.length },
    differences: [],
  };

  // 比较退出码
  if (outputA.exitCode !== outputB.exitCode) {
    results.differences.push({
      type: 'exit_code',
      a: outputA.exitCode,
      b: outputB.exitCode,
    });
  }

  // 比较输出长度
  const stdoutDiff = Math.abs(outputA.stdout.length - outputB.stdout.length);
  if (stdoutDiff > 100) {
    results.differences.push({
      type: 'stdout_length',
      a: outputA.stdout.length,
      b: outputB.stdout.length,
      diff: stdoutDiff,
    });
  }

  // 检查生成的文件
  const filesA = await getGeneratedFiles(outputA.runDir);
  const filesB = await getGeneratedFiles(outputB.runDir);
  
  results.filesA = filesA;
  results.filesB = filesB;
  
  // 找出差异文件
  const allFiles = new Set([...filesA.map(f => f.name), ...filesB.map(f => f.name)]);
  for (const file of allFiles) {
    const fileA = filesA.find(f => f.name === file);
    const fileB = filesB.find(f => f.name === file);
    
    if (!fileA || !fileB) {
      results.differences.push({
        type: 'file_missing',
        file,
        existsInA: !!fileA,
        existsInB: !!fileB,
      });
    } else if (fileA.size !== fileB.size) {
      results.differences.push({
        type: 'file_size',
        file,
        sizeA: fileA.size,
        sizeB: fileB.size,
      });
    }
  }

  return results;
}

async function getGeneratedFiles(runDir) {
  const files = [];
  
  async function scanDir(dir) {
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          await scanDir(fullPath);
        } else if (entry.isFile()) {
          const stats = await stat(fullPath);
          files.push({
            name: fullPath.replace(runDir + '/', ''),
            size: stats.size,
            mtime: stats.mtime,
          });
        }
      }
    } catch (e) {
      // 忽略权限错误
    }
  }
  
  await scanDir(runDir);
  return files;
}

// ============================================================
// 主函数
// ============================================================

async function main() {
  const args = process.argv.slice(2);
  const config = parseArgs(args);

  if (!config.input || !config.outputDir) {
    console.error('错误: 需要指定 --input 和 --output-dir');
    showHelp();
    process.exit(1);
  }

  if (!existsSync(config.input)) {
    console.error(`错误: 输入文件不存在: ${config.input}`);
    process.exit(1);
  }

  console.log('╔════════════════════════════════════════════════════════════╗');
  console.log('║          A/B 测试自动化工具                                ║');
  console.log('╚════════════════════════════════════════════════════════════╝');
  console.log(`\n📝 输入: ${config.input}`);
  console.log(`📂 输出目录: ${config.outputDir}`);
  console.log(`🔄 模式: ${config.mode}`);
  console.log(`📦 版本A: ${config.versionA}`);
  console.log(`📦 版本B: ${config.versionB}`);
  console.log(`⚡ 并行: ${config.parallel}`);

  // 读取 brief
  const briefContent = await readFile(config.input, 'utf-8');
  
  // 生成运行ID
  const runId = `ab-${Date.now()}`;
  
  // 创建输出目录
  await mkdir(config.outputDir, { recursive: true });

  // 运行 A/B 测试
  console.log('\n────────────────────────────────────────────────────────────');
  console.log('🚀 开始 A/B 测试');
  console.log('────────────────────────────────────────────────────────────');

  let resultA, resultB;

  if (config.parallel) {
    console.log('\n📦 并行运行版本 A 和 B...');
    [resultA, resultB] = await Promise.all([
      runVersion(config.versionA, briefContent, config.mode, `${runId}-a`),
      runVersion(config.versionB, briefContent, config.mode, `${runId}-b`),
    ]);
  } else {
    console.log('\n📦 运行版本 A...');
    resultA = await runVersion(config.versionA, briefContent, config.mode, `${runId}-a`);
    console.log('\n📦 运行版本 B...');
    resultB = await runVersion(config.versionB, briefContent, config.mode, `${runId}-b`);
  }

  // 比较结果
  console.log('\n────────────────────────────────────────────────────────────');
  console.log('📊 比较结果');
  console.log('────────────────────────────────────────────────────────────');

  const comparison = await compareOutputs(resultA, resultB);

  // 保存结果
  const resultPath = join(config.outputDir, 'ab-comparison.json');
  await writeFile(resultPath, JSON.stringify({
    timestamp: new Date().toISOString(),
    config,
    comparison,
    stdoutA: resultA.stdout,
    stdoutB: resultB.stdout,
  }, null, 2));

  console.log(`\n📄 详细比较结果: ${resultPath}`);

  // 打印摘要
  console.log('\n════════════════════════════════════════════════════════════');
  console.log('📈 测试摘要');
  console.log('════════════════════════════════════════════════════════════');
  console.log(`  版本A 退出码: ${comparison.a.exitCode}`);
  console.log(`  版本B 退出码: ${comparison.b.exitCode}`);
  console.log(`  输出差异: ${comparison.differences.length} 项`);
  
  if (comparison.differences.length === 0) {
    console.log('\n  ✅ 两个版本输出完全一致');
  } else {
    console.log('\n  ⚠️  发现差异:');
    for (const diff of comparison.differences) {
      console.log(`    - ${diff.type}:`, diff);
    }
  }

  // 生成报告
  const reportPath = join(config.outputDir, 'ab-report.md');
  const report = generateReport(config, comparison, resultA, resultB);
  await writeFile(reportPath, report);
  console.log(`\n📄 测试报告: ${reportPath}`);

  process.exit(comparison.differences.length > 0 ? 1 : 0);
}

function generateReport(config, comparison, resultA, resultB) {
  return `# A/B 测试报告

## 配置

- 输入文件: ${config.input}
- 运行模式: ${config.mode}
- 版本A: ${config.versionA}
- 版本B: ${config.versionB}
- 测试时间: ${new Date().toISOString()}

## 结果摘要

| 指标 | 版本A | 版本B |
|------|-------|-------|
| 退出码 | ${comparison.a.exitCode} | ${comparison.b.exitCode} |
| stdout长度 | ${comparison.a.stdoutLength} | ${comparison.b.stdoutLength} |
| stderr长度 | ${comparison.a.stderrLength} | ${comparison.b.stderrLength} |

## 差异分析

${comparison.differences.length === 0 
  ? '✅ 两个版本输出完全一致' 
  : comparison.differences.map(d => `- **${d.type}**: ${JSON.stringify(d)}`).join('\n')}

## 生成文件

### 版本A
${comparison.filesA.map(f => `- ${f.name} (${f.size} bytes)`).join('\n')}

### 版本B
${comparison.filesB.map(f => `- ${f.name} (${f.size} bytes)`).join('\n')}

## 标准输出

### 版本A
\`\`\`
${resultA.stdout.slice(0, 2000)}
\`\`\`

### 版本B
\`\`\`
${resultB.stdout.slice(0, 2000)}
\`\`\`
`;
}

main().catch(console.error);
