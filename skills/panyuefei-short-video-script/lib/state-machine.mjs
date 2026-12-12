#!/usr/bin/env node

/**
 * Content-Agentic 状态机模块
 * 
 * 职责：
 * 1. 定义完整状态流转规则
 * 2. 校验状态转换合法性
 * 3. 自动更新状态
 * 4. 阻止非法跳转
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

// ============== 状态定义 ==============

/**
 * 任务阶段定义
 */
export const STAGES = {
  // 初始阶段
  CHIEF_EDITOR: 'chief_editor',           // 主编基线
  RADAR: 'radar',                         // 情报雷达
  OUTLINE_PROPOSED: 'outline_proposed',    // 方案已提交
  OUTLINE_SELECTED: 'outline_selected',    // 方案已选择
  DIRECTOR_PREWRITE: 'director_prewrite',   // 编导前置
  WRITER_DRAFT: 'writer_draft',           // 主笔草稿
  DIRECTOR: 'director',                    // 编导执行
  REVIEW: 'review',                        // 审核
  OPERATIONS: 'operations',                // 运营包装
  PUBLISH: 'publish',                     // 发布
  COMPLETED: 'completed'                   // 已完成
};

/**
 * 运行模式与必需阶段映射
 */
export const MANDATORY_CHECKPOINTS = {
  fast: ['chief_editor', 'writer_draft', 'review'],
  standard: ['chief_editor', 'outline_proposed', 'outline_selected', 'writer_draft', 'review'],
  deep: ['chief_editor', 'radar', 'outline_proposed', 'outline_selected', 'director_prewrite', 'writer_draft', 'director', 'review', 'operations', 'publish']
};

/**
 * 状态流转规则
 */
const STATE_TRANSITIONS = {
  // 主编阶段
  [STAGES.CHIEF_EDITOR]: {
    next: [STAGES.RADAR, STAGES.OUTLINE_PROPOSED, STAGES.DIRECTOR_PREWRITE, STAGES.WRITER_DRAFT],
    requires: {}
  },
  
  // 情报雷达阶段
  [STAGES.RADAR]: {
    next: [STAGES.OUTLINE_PROPOSED],
    requires: { type: 'deep' }
  },
  
  // 方案大纲阶段
  [STAGES.OUTLINE_PROPOSED]: {
    next: [STAGES.OUTLINE_SELECTED, STAGES.CHIEF_EDITOR],
    requires: { outline_gate_required: true }
  },
  
  [STAGES.OUTLINE_SELECTED]: {
    next: [STAGES.DIRECTOR_PREWRITE, STAGES.CHIEF_EDITOR],
    requires: { outline_selected: true }
  },
  
  // 编导前置阶段
  [STAGES.DIRECTOR_PREWRITE]: {
    next: [STAGES.WRITER_DRAFT],
    requires: { director_prewrite_ready: true }
  },
  
  // 主笔阶段
  [STAGES.WRITER_DRAFT]: {
    next: [STAGES.DIRECTOR, STAGES.REVIEW],
    requires: { writer_source: 'authored-input' }
  },
  
  // 编导执行阶段
  [STAGES.DIRECTOR]: {
    next: [STAGES.REVIEW],
    requires: {}
  },
  
  // 审核阶段
  [STAGES.REVIEW]: {
    next: [STAGES.WRITER_DRAFT, STAGES.DIRECTOR, STAGES.RADAR, STAGES.OPERATIONS],
    requires: { review_passed: true }
  },
  
  // 运营阶段
  [STAGES.OPERATIONS]: {
    next: [STAGES.PUBLISH, STAGES.REVIEW],
    requires: { operations_ready: true }
  },
  
  // 发布阶段
  [STAGES.PUBLISH]: {
    next: [STAGES.COMPLETED],
    requires: { publish_ready: true }
  },
  
  // 完成阶段
  [STAGES.COMPLETED]: {
    next: [],
    requires: {}
  }
};

// ============== 核心函数 ==============

/**
 * 校验状态转换是否合法
 * @param {string} currentStage - 当前阶段
 * @param {string} targetStage - 目标阶段
 * @param {object} context - 上下文（当前status.json内容）
 * @returns {{valid: boolean, error?: string}}
 */
export function validateTransition(currentStage, targetStage, context = {}) {
  const current = STATE_TRANSITIONS[currentStage];
  
  if (!current) {
    return { valid: false, error: `未知阶段: ${currentStage}` };
  }
  
  // 检查目标阶段是否在允许列表中
  if (!current.next.includes(targetStage)) {
    return { 
      valid: false, 
      error: `阶段 ${currentStage} 不能直接跳转到 ${targetStage}，允许的目标: ${current.next.join(', ')}` 
    };
  }
  
  // 检查前置条件
  if (current.requires) {
    for (const [key, value] of Object.entries(current.requires)) {
      if (context[key] !== value) {
        return { 
          valid: false, 
          error: `阶段跳转需要前置条件: ${key} = ${value}，当前值: ${context[key]}` 
        };
      }
    }
  }
  
  return { valid: true };
}

/**
 * 校验运行模式的必需检查点
 * @param {string} mode - 运行模式 (fast/standard/deep)
 * @param {string[]} completedStages - 已完成的阶段列表
 * @returns {{valid: boolean, missing?: string[]}}
 */
export function validateCheckpoints(mode, completedStages) {
  const required = MANDATORY_CHECKPOINTS[mode] || MANDATORY_CHECKPOINTS.standard;
  const missing = required.filter(s => !completedStages.includes(s));
  
  if (missing.length > 0) {
    return { valid: false, missing };
  }
  
  return { valid: true };
}

// 阶段别名映射（兼容旧格式）
const STAGE_ALIASES = {
  'operations_ready': STAGES.OPERATIONS,
  'review_passed': STAGES.REVIEW,
  'director_prewrite_ready': STAGES.DIRECTOR_PREWRITE,
  'outline_selected': STAGES.OUTLINE_SELECTED,
  'outline_proposed': STAGES.OUTLINE_PROPOSED,
  'radar_completed': STAGES.RADAR,
  'publish_ready': STAGES.PUBLISH,
  'completed': STAGES.COMPLETED
};

/**
 * 获取当前阶段信息
 * @param {object} status - status.json内容
 * @returns {string} 当前阶段
 */
export function getCurrentStage(status) {
  const stage = status.current_stage || status.stage;
  
  // 直接返回阶段名（可能是别名）
  if (stage) {
    // 检查是否需要转换为标准阶段
    if (STAGE_ALIASES[stage]) {
      return STAGE_ALIASES[stage];
    }
    // 检查是否已是标准阶段
    if (Object.values(STAGES).includes(stage)) {
      return stage;
    }
    // 尝试匹配 _ready 后缀
    const normalized = stage.replace(/_ready$/, '').toUpperCase();
    if (STAGES[normalized]) {
      return STAGES[normalized];
    }
  }
  
  // 兼容旧格式：基于其他字段推断
  if (status.publish_ready) return STAGES.PUBLISH;
  if (status.operations_ready) return STAGES.OPERATIONS;
  if (status.review_passed) return STAGES.REVIEW;
  if (status.director_prewrite_ready) return STAGES.DIRECTOR_PREWRITE;
  if (status.outline_selected) return STAGES.OUTLINE_SELECTED;
  if (status.outline_proposed) return STAGES.OUTLINE_PROPOSED;
  if (status.radar_completed) return STAGES.RADAR;
  
  return STAGES.CHIEF_EDITOR;
}

/**
 * 读取任务状态
 * @param {string} runId - 任务ID
 * @returns {object} status.json内容
 */
export function loadStatus(runId) {
  const runsDir = path.join(process.cwd(), 'runs');
  const statusPath = path.join(runsDir, runId, 'status.json');
  
  if (!fs.existsSync(statusPath)) {
    throw new Error(`任务不存在: ${runId}`);
  }
  
  return JSON.parse(fs.readFileSync(statusPath, 'utf-8'));
}

/**
 * 更新任务状态
 * @param {string} runId - 任务ID
 * @param {object} updates - 要更新的字段
 */
export function updateStatus(runId, updates) {
  const runsDir = path.join(process.cwd(), 'runs');
  const statusPath = path.join(runsDir, runId, 'status.json');
  
  if (!fs.existsSync(statusPath)) {
    throw new Error(`任务不存在: ${runId}`);
  }
  
  const status = JSON.parse(fs.readFileSync(statusPath, 'utf-8'));
  const newStatus = { ...status, ...updates, updated_at: new Date().toISOString() };
  
  fs.writeFileSync(statusPath, JSON.stringify(newStatus, null, 2));
  
  return newStatus;
}

/**
 * 执行状态转换
 * @param {string} runId - 任务ID
 * @param {string} targetStage - 目标阶段
 * @param {object} updates - 额外更新字段
 * @returns {{success: boolean, status?: object, error?: string}}
 */
export function transition(runId, targetStage, updates = {}) {
  const status = loadStatus(runId);
  const currentStage = getCurrentStage(status);
  
  // 校验转换
  const validation = validateTransition(currentStage, targetStage, status);
  if (!validation.valid) {
    return { success: false, error: validation.error };
  }
  
  // 执行转换
  const stageField = 'current_stage';
  const newStatus = updateStatus(runId, {
    [stageField]: targetStage,
    ...updates
  });
  
  return { success: true, status: newStatus };
}

/**
 * 强制状态跳转（用于修复异常状态）
 * @param {string} runId - 任务ID
 * @param {string} targetStage - 目标阶段
 * @param {object} updates - 额外更新字段
 */
export function forceTransition(runId, targetStage, updates = {}) {
  console.warn(`[警告] 强制状态跳转: ${runId} -> ${targetStage}`);
  return updateStatus(runId, {
    current_stage: targetStage,
    ...updates
  });
}

// ============== CLI 入口 ==============

function main() {
  const args = process.argv.slice(2);
  const command = args[0];
  
  if (command === 'validate') {
    const runId = args[1];
    const targetStage = args[2];
    
    try {
      const status = loadStatus(runId);
      const currentStage = getCurrentStage(status);
      const validation = validateTransition(currentStage, targetStage, status);
      
      if (validation.valid) {
        console.log(`✓ 状态转换合法: ${currentStage} -> ${targetStage}`);
        process.exit(0);
      } else {
        console.error(`✗ ${validation.error}`);
        process.exit(1);
      }
    } catch (e) {
      console.error(`错误: ${e.message}`);
      process.exit(1);
    }
  }
  
  if (command === 'checkpoints') {
    const mode = args[1] || 'standard';
    const stages = args[2] ? args[2].split(',') : [];
    
    const validation = validateCheckpoints(mode, stages);
    
    if (validation.valid) {
      console.log(`✓ 检查点通过`);
      process.exit(0);
    } else {
      console.error(`✗ 缺少检查点: ${validation.missing.join(', ')}`);
      process.exit(1);
    }
  }
  
  if (command === 'transition') {
    const runId = args[1];
    const targetStage = args[2];
    
    try {
      const result = transition(runId, targetStage);
      
      if (result.success) {
        console.log(`✓ 状态已更新: ${result.status.current_stage}`);
        process.exit(0);
      } else {
        console.error(`✗ ${result.error}`);
        process.exit(1);
      }
    } catch (e) {
      console.error(`错误: ${e.message}`);
      process.exit(1);
    }
  }
  
  console.log(`
用法:
  node state-machine.mjs validate <run_id> <target_stage>
  node state-machine.mjs check <mode> <stages>
  node state-machine.mjs transition <run_id> <target_stage>

示例:
  node state-machine.mjs validate 20260819-1509-雷鸟io review
  node state-machine.mjs checkpoints standard chief_editor,writer_draft,review
  node state-machine.mjs transition 20260819-1509-雷鸟io review
  `);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}

export default {
  STAGES,
  MANDATORY_CHECKPOINTS,
  validateTransition,
  validateCheckpoints,
  getCurrentStage,
  loadStatus,
  updateStatus,
  transition,
  forceTransition
};
