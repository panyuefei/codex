#!/usr/bin/env node

/**
 * Content-Agentic 流程守卫脚本
 * 
 * 职责：
 * 1. 在调用各模块前验证状态合法性
 * 2. 校验运行模式的必需检查点
 * 3. 阻止非法状态跳转
 * 
 * 用法：
 *   node guard.mjs <module> <run_id> [module_args...]
 * 
 * 示例：
 *   node guard.mjs draft "20260819-1509-雷鸟io" --input script.md --write
 */

import process from 'node:process';
import { spawn } from 'node:child_process';
import { validateTransition, validateCheckpoints, getCurrentStage, loadStatus } from '../lib/state-machine.mjs';

// 模块与合法前置阶段映射
const MODULE_PREREQUISITES = {
  'draft.mjs': {
    stage: 'writer_draft',
    requires: ['outline_selected', 'director_prewrite'],
    alt: 'WRITER_DRAFT'
  },
  'visual.mjs': {
    stage: 'director',
    requires: ['writer_draft', 'outline_selected'],
    alt: 'DIRECTOR'
  },
  'review.mjs': {
    stage: 'review',
    requires: ['writer_draft', 'director'],
    alt: 'REVIEW'
  },
  'ops.mjs': {
    stage: 'operations',
    requires: ['review'],
    alt: 'OPERATIONS'
  },
  'publish.mjs': {
    stage: 'publish',
    requires: ['operations'],
    alt: 'PUBLISH'
  },
  'outline.mjs': {
    stage: 'outline_proposed',
    requires: ['chief_editor'],
    alt: 'OUTLINE_PROPOSED'
  },
  'lock-axis.mjs': {
    stage: 'radar',
    requires: ['chief_editor'],
    alt: 'RADAR'
  }
};

function usage() {
  return `Content-Agentic 流程守卫

用法:
  node guard.mjs <module> <run_id> [module_args...]

示例:
  node guard.mjs draft "20260819-1509-雷鸟io" --input script.md --write
  node guard.mjs review "20260819-1509-雷鸟io" --write

支持的模块:
  - draft.mjs   主笔
  - visual.mjs  编导
  - review.mjs  审核
  - ops.mjs     运营
  - publish.mjs 发布
  - outline.mjs 方案大纲
  - lock-axis.mjs 主轴锁定

选项:
  --check-only   只验证状态，不执行模块
  --force       强制执行（跳过验证）
`;
}

async function main() {
  const args = process.argv.slice(2);
  
  if (args.length < 2) {
    console.log(usage());
    process.exit(1);
  }
  
  const module = args[0];
  const runId = args[1];
  const moduleArgs = args.slice(2);
  
  // 检查是否是受保护的模块
  const prereq = MODULE_PREREQUISITES[module];
  if (!prereq) {
    // 不受保护的模块直接执行
    console.log(`[INFO] 模块 ${module} 不需要状态验证`);
    return executeModule(module, runId, moduleArgs);
  }
  
  // 检查是否强制执行
  const force = moduleArgs.includes('--force');
  if (force) {
    console.log(`[警告] 强制执行模式，跳过状态验证`);
    return executeModule(module, runId, moduleArgs.filter(a => a !== '--force'));
  }
  
  try {
    // 加载当前状态
    const status = loadStatus(runId);
    const currentStage = getCurrentStage(status);
    const mode = status.mode || 'standard';
    
    console.log(`[状态] 当前阶段: ${currentStage}`);
    console.log(`[模式] 运行模式: ${mode}`);
    
    // 验证状态转换
    const validation = validateTransition(currentStage, prereq.stage, status);
    if (!validation.valid) {
      console.error(`[错误] ${validation.error}`);
      console.log(`\n使用 --force 强制执行（不推荐）`);
      process.exit(1);
    }
    
    console.log(`[通过] 状态验证通过`);
    
    // 执行模块
    return executeModule(module, runId, moduleArgs);
    
  } catch (e) {
    console.error(`[错误] ${e.message}`);
    process.exit(1);
  }
}

function executeModule(module, runId, args) {
  // 确保模块名有.mjs后缀
  const moduleName = module.endsWith('.mjs') ? module : `${module}.mjs`;
  const binPath = `./bin/${moduleName}`;
  const fullArgs = [binPath, runId, ...args];
  
  console.log(`[执行] node ${fullArgs.join(' ')}`);
  
  const child = spawn('node', fullArgs, {
    cwd: process.cwd(),
    stdio: 'inherit'
  });
  
  child.on('exit', (code) => {
    process.exit(code);
  });
}

main();
