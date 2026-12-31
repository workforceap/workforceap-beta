/**
 * Age calculation and minor status utilities
 */

export function calculateAge(dob: Date | string): number {
  const birthDate = typeof dob === 'string' ? new Date(dob) : dob;
  const today = new Date();
  let age = today.getFullYear() - birthDate.getFullYear();
  const monthDiff = today.getMonth() - birthDate.getMonth();
  
  if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < birthDate.getDate())) {
    age--;
  }
  
  return age;
}

export type AgeGroup = 'under14' | 'youth14to17' | 'adult18plus';

export function getAgeGroup(dob: Date | string | null): AgeGroup {
  if (!dob) return 'adult18plus';
  const age = calculateAge(dob);
  if (age < 14) return 'under14';
  if (age < 18) return 'youth14to17';
  return 'adult18plus';
}

