/**
 * Memory Consolidation Profile Types
 *
 * Holds the profile type definitions consumed by the consolidation output
 * bus, the semantic-fact summary writer and sleep consolidation.
 *
 * The original MemoryConsolidator producer was unreachable dead code (no
 * caller anywhere in src/) and was removed in F4.9.
 */

export interface UserMemoryProfile {
  userId: string;
  profileCreated: Date;
  lastUpdated: Date;
  
  // Conversation patterns
  totalSessions: number;
  totalMessages: number;
  avgSessionLength: number;
  preferredTopics: TopicSummary[];
  communicationStyle: CommunicationStyle;
  
  // Knowledge areas
  expertiseAreas: ExpertiseArea[];
  interestAreas: InterestArea[];
  keyEntities: EntitySummary[];
  
  // Temporal patterns
  activityPatterns: ActivityPattern[];
  knowledgeEvolution: KnowledgeEvolution[];
  
  // Memory statistics
  memoryStats: MemoryStatistics;
}

export interface TopicSummary {
  topic: string;
  frequency: number;
  lastMentioned: Date;
  relatedTopics: string[];
  sentimentScore: number;
  confidenceLevel: number;
}

export interface CommunicationStyle {
  formalityLevel: number; // 0-1 scale
  technicalDepth: number; // 0-1 scale
  questionFrequency: number;
  avgMessageLength: number;
  preferredResponseLength: 'brief' | 'detailed' | 'comprehensive';
  commonPhrases: string[];
}

export interface ExpertiseArea {
  domain: string;
  confidenceLevel: number;
  evidenceCount: number;
  keyTerms: string[];
  relatedProjects: string[];
  knowledgeDepth: 'beginner' | 'intermediate' | 'advanced' | 'expert';
}

export interface InterestArea {
  topic: string;
  interestLevel: number;
  engagementHistory: EngagementPoint[];
  relatedQuestions: string[];
  learningProgression: LearningPoint[];
}

export interface EntitySummary {
  entityId: string;
  entityName: string;
  entityType: string;
  mentionCount: number;
  relationship: 'personal' | 'professional' | 'interest' | 'project';
  lastInteraction: Date;
  contextSummary: string;
}

export interface ActivityPattern {
  timeRange: 'daily' | 'weekly' | 'monthly';
  pattern: Record<string, number>;
  peakActivity: string;
  quietPeriods: string[];
}

export interface KnowledgeEvolution {
  domain: string;
  timelineSessions: string[];
  progressionPoints: LearningPoint[];
  skillDevelopment: SkillDevelopment[];
}

export interface EngagementPoint {
  sessionId: string;
  timestamp: Date;
  engagementLevel: number;
  topics: string[];
}

export interface LearningPoint {
  sessionId: string;
  timestamp: Date;
  concept: string;
  understandingLevel: number;
  questions: string[];
}

export interface SkillDevelopment {
  skill: string;
  startLevel: number;
  currentLevel: number;
  evidence: string[];
  milestones: Date[];
}

export interface MemoryStatistics {
  totalEpisodicEvents: number;
  totalSemanticFacts: number;
  totalKnowledgeNodes: number;
  averageSessionQuality: number;
  memoryRetentionRate: number;
  crossSessionConnections: number;
}
