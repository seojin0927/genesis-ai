pub fn sum_scores(values: &[u32]) -> u32 {
    values.iter().copied().sum()
}
#[cfg(test)] mod tests { use super::*; #[test] fn overflow_is_reported() {
    assert!(sum_scores(&[u32::MAX, 1]).is_err());
    assert_eq!(sum_scores(&[1, 2, 3]), Ok(6));
    assert_eq!(sum_scores(&[]), Ok(0));
    assert_eq!(sum_scores(&[u32::MAX]), Ok(u32::MAX));
} }
