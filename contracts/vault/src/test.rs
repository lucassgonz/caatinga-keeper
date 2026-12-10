extern crate std;

use super::*;
use soroban_sdk::testutils::Address as _;

fn setup(env: &Env) -> (VaultClient<'_>, Address, Address) {
    env.mock_all_auths();
    let admin = Address::generate(env);
    let keeper = Address::generate(env);
    let id = env.register(Vault, (admin.clone(), keeper.clone(), 6_000u32));
    (VaultClient::new(env, &id), admin, keeper)
}

#[test]
fn deposit_and_rebalance() {
    let env = Env::default();
    let (c, _, _) = setup(&env);
    let user = Address::generate(&env);
    c.deposit(&user, &1_000);
    assert_eq!(c.balance(&user), 1_000);
    let moved = c.rebalance(&1);
    assert_eq!(moved, 600);
    let st = c.state();
    assert_eq!(st.deployed, 600);
    assert_eq!(st.rebalances, 1);
    assert!(c.job_done(&1));
}

#[test]
fn job_is_idempotent() {
    let env = Env::default();
    let (c, _, _) = setup(&env);
    let user = Address::generate(&env);
    c.deposit(&user, &1_000);
    c.rebalance(&7);
    c.deposit(&user, &500);
    let err = c.try_rebalance(&7).unwrap_err().unwrap();
    assert_eq!(err, Error::JobAlreadyProcessed.into());
}

#[test]
fn nothing_to_rebalance() {
    let env = Env::default();
    let (c, _, _) = setup(&env);
    let err = c.try_rebalance(&1).unwrap_err().unwrap();
    assert_eq!(err, Error::NothingToRebalance.into());
}

#[test]
fn withdraw_respects_liquidity() {
    let env = Env::default();
    let (c, _, _) = setup(&env);
    let user = Address::generate(&env);
    c.deposit(&user, &1_000);
    c.rebalance(&1);
    let err = c.try_withdraw(&user, &500).unwrap_err().unwrap();
    assert_eq!(err, Error::InsufficientLiquidity.into());
    c.withdraw(&user, &400);
    assert_eq!(c.balance(&user), 600);
}

#[test]
fn version_matches_feature() {
    let env = Env::default();
    let (c, _, _) = setup(&env);
    assert_eq!(c.version(), VERSION);
}
