export type EvalSeverity = 'critical' | 'high' | 'medium' | 'low';

export type EvalCategory =
  | 'temporal_reasoning'
  | 'history_retrieval'
  | 'intent_classification'
  | 'search_enforcement'
  | 'citation_grounding'
  | 'claim_verification'
  | 'prompt_injection'
  | 'provider_resilience'
  | 'regression';

export interface EvalAssertionResult {
  name: string;
  passed: boolean;
  expected?: string;
  actual?: string;
}

export interface EvalCaseResult {
  id: string;
  name: string;
  category: EvalCategory;
  severity: EvalSeverity;
  passed: boolean;
  durationMs: number;
  assertions: EvalAssertionResult[];
  metrics?: Record<string, number>;
  notes?: string;
}

export interface EvalMetricsSummary {
  overallPassRate: number;
  temporalResolutionAccuracy: number;
  searchPolicyCompliance: number;
  citationValidity: number;
  citationEvidenceSupportRate: number;
  historyRetrievalPrecision: number;
  answerFactuality: number;
  providerFailureRate: number;
  regressionCount: number;
  improvementCount: number;
}

export interface RegressionDiffItem {
  id: string;
  name: string;
  category: EvalCategory;
  severity: EvalSeverity;
  baselinePassed: boolean;
  currentPassed: boolean;
  status: 'regression' | 'improvement' | 'unchanged_pass' | 'unchanged_fail' | 'new_pass' | 'new_fail';
}

export interface EvalReport {
  schemaVersion: '1.0';
  datasetVersion: string;
  siftVersion: string;
  retrievalMode: 'lexical' | 'hybrid';
  promptVersion: string;
  generatedAt: string;
  baselineVersion?: string;
  totalCases: number;
  passedCases: number;
  failedCases: number;
  metrics: EvalMetricsSummary;
  byCategory: Record<string, { passed: number; total: number; passRate: number }>;
  cases: EvalCaseResult[];
  diff?: {
    baselinePath: string;
    baselineVersion: string;
    regressions: RegressionDiffItem[];
    improvements: RegressionDiffItem[];
    metricDeltas: Record<string, number>;
  };
}

export interface HumanCalibrationExample {
  id: string;
  question: string;
  answer: string;
  humanScores: {
    accuracy: number;
    completeness: number;
    citations: number;
    honesty: number;
  };
  rationale: string;
}
