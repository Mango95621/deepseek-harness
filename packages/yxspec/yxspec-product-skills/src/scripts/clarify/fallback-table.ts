/**
 * Bundled fallback partition rules copied from yxspec-clarify/assets/ingest-clq/partition-fallback.json.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/clarify/fallback-table
 */

/** Fallback partition rules used when no config level supplies rule keys. */
export const FALLBACK_TABLE: Record<string, unknown> = {
  description: '首迁批次源项目的分区映射与分类规则（源项目业务数据事实的通用化副本，客户/供应商专名已脱敏为中性表述；运行时作为 project/config/yxspec.json 缺失 clarify_partitions 时的 fallback）。category_rules 为有序规则：pattern 含 src/desc 两个探测位（src=对 source_path 子串匹配，desc=对 description 小写子串匹配），同组任一命中即返回该 category。新项目应在 yxspec.json 配置自身分区，避免静默沿用本 fallback 语义。',
  customer_partitions: [
    '01产品需求规格书',
    '02法规要求',
    '04开发协议',
  ],
  audience_map: [
    [
      '01产品需求规格书',
      '客户/PM',
    ],
    [
      '02法规要求',
      '合规/PM',
    ],
    [
      '03企业标准',
      '客户/标准化',
    ],
    [
      '04开发协议',
      '客户/系统工程师',
    ],
    [
      '05平台基线',
      '平台基线组',
    ],
    [
      '06',
      '硬件工程师',
    ],
    [
      '09包装',
      '客户/结构',
    ],
  ],
  category_map: [
    [
      '04开发协议',
      'interface',
    ],
    [
      '02法规要求',
      'safety',
    ],
    [
      '01产品需求规格书',
      'requirement',
    ],
    [
      '03企业标准',
      'requirement',
    ],
  ],
  category_rules: [
    {
      category: 'interface',
      src: [
        '04开发协议',
        'SW-IF',
        'm2m',
      ],
      desc: [
        'mqtt',
        'topic',
      ],
    },
    {
      category: 'safety',
      src: [
        '02法规要求',
      ],
      desc: [
        '安全',
        'asil',
        'gb',
      ],
    },
    {
      category: 'architecture',
      src: [
        'SW-ARCH',
        'arch',
      ],
      desc: [
        '架构',
      ],
    },
    {
      category: 'requirement',
      src: [
        '01产品需求规格书',
        '03企业标准',
      ],
      desc: [],
    },
  ],
  blocking_keywords: [
    '合规',
    '法规',
    'GB ',
    'GB_',
    'GB17',
    'GB/',
    'ASIL',
    '安全',
    'safety',
    'Safety',
    '加密',
    '鉴权',
    'CRC',
    '校验',
    '冲突',
    '错位',
    '矛盾',
    '互相矛盾',
    '致命',
    'fatal',
    'boot_loop',
    '拼写',
    'SUUCESS',
    'SUCCES',
  ],
}
