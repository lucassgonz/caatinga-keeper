#![no_std]
//! Keeper Vault: a rebalancing vault that a backend keeper keeps on target.
//!
//! * Users `deposit` / `withdraw` (internal accounting: idle vs deployed).
//! * The keeper calls `rebalance(job_id)` to move funds toward `target_bps`.
//!   Every `job_id` can be processed exactly once (on-chain idempotency).
//! * The admin can `upgrade(new_wasm_hash)` in place; storage survives.
//!
//! v2 (cargo feature `v2`) adds a keeper fee on rebalances, a `fee` field in
//! the `rebalanced` event and a new `stats()` view, while staying
//! storage-compatible with v1.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error,
    Address, BytesN, Env,
};

#[cfg(not(feature = "v2"))]
pub const VERSION: u32 = 1;
#[cfg(feature = "v2")]
pub const VERSION: u32 = 2;

/// Keeper fee in basis points of the moved amount (v2 only).
#[cfg(feature = "v2")]
pub const KEEPER_FEE_BPS: i128 = 10;

const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 7 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 30 * DAY_IN_LEDGERS;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    InvalidAmount = 1,
    InvalidTarget = 2,
    InsufficientBalance = 3,
    InsufficientLiquidity = 4,
    JobAlreadyProcessed = 5,
    NothingToRebalance = 6,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    Keeper,
    TargetBps,
    Idle,
    Deployed,
    Rebalances,
    Fees,
    Balance(Address),
    Job(u64),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultState {
    pub version: u32,
    pub idle: i128,
    pub deployed: i128,
    pub target_bps: u32,
    pub rebalances: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Stats {
    pub rebalances: u64,
    pub fees_collected: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Deposit {
    #[topic]
    pub user: Address,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Withdraw {
    #[topic]
    pub user: Address,
    pub amount: i128,
}

#[cfg(not(feature = "v2"))]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Rebalanced {
    #[topic]
    pub job_id: u64,
    pub moved: i128,
    pub idle: i128,
    pub deployed: i128,
}

#[cfg(feature = "v2")]
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Rebalanced {
    #[topic]
    pub job_id: u64,
    pub moved: i128,
    pub idle: i128,
    pub deployed: i128,
    pub fee: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TargetSet {
    pub target_bps: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Upgraded {
    pub from_version: u32,
    pub new_wasm_hash: BytesN<32>,
}

#[contract]
pub struct Vault;

fn bump(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn get_i128(env: &Env, key: &DataKey) -> i128 {
    env.storage().instance().get(key).unwrap_or(0)
}

fn admin(env: &Env) -> Address {
    env.storage().instance().get(&DataKey::Admin).unwrap()
}

fn keeper(env: &Env) -> Address {
    env.storage().instance().get(&DataKey::Keeper).unwrap()
}

#[contractimpl]
impl Vault {
    pub fn __constructor(env: Env, admin: Address, keeper: Address, target_bps: u32) {
        if target_bps > 10_000 {
            panic_with_error!(&env, Error::InvalidTarget);
        }
        let s = env.storage().instance();
        s.set(&DataKey::Admin, &admin);
        s.set(&DataKey::Keeper, &keeper);
        s.set(&DataKey::TargetBps, &target_bps);
        s.set(&DataKey::Idle, &0i128);
        s.set(&DataKey::Deployed, &0i128);
        s.set(&DataKey::Rebalances, &0u64);
        bump(&env);
    }

    pub fn version(_env: Env) -> u32 {
        VERSION
    }

    pub fn state(env: Env) -> VaultState {
        let s = env.storage().instance();
        VaultState {
            version: VERSION,
            idle: get_i128(&env, &DataKey::Idle),
            deployed: get_i128(&env, &DataKey::Deployed),
            target_bps: s.get(&DataKey::TargetBps).unwrap_or(0),
            rebalances: s.get(&DataKey::Rebalances).unwrap_or(0),
        }
    }

    pub fn balance(env: Env, user: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::Balance(user))
            .unwrap_or(0)
    }

    /// True if `job_id` was already executed (lets the keeper check cheaply).
    pub fn job_done(env: Env, job_id: u64) -> bool {
        env.storage().persistent().has(&DataKey::Job(job_id))
    }

    pub fn deposit(env: Env, from: Address, amount: i128) {
        from.require_auth();
        if amount <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        let key = DataKey::Balance(from.clone());
        let bal: i128 = env.storage().persistent().get(&key).unwrap_or(0);
        env.storage().persistent().set(&key, &(bal + amount));
        env.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        let idle = get_i128(&env, &DataKey::Idle) + amount;
        env.storage().instance().set(&DataKey::Idle, &idle);
        bump(&env);
        Deposit { user: from, amount }.publish(&env);
    }

    pub fn withdraw(env: Env, to: Address, amount: i128) {
        to.require_auth();
        if amount <= 0 {
            panic_with_error!(&env, Error::InvalidAmount);
        }
        let key = DataKey::Balance(to.clone());
        let bal: i128 = env.storage().persistent().get(&key).unwrap_or(0);
        if bal < amount {
            panic_with_error!(&env, Error::InsufficientBalance);
        }
        let idle = get_i128(&env, &DataKey::Idle);
        if idle < amount {
            panic_with_error!(&env, Error::InsufficientLiquidity);
        }
        env.storage().persistent().set(&key, &(bal - amount));
        env.storage().instance().set(&DataKey::Idle, &(idle - amount));
        bump(&env);
        Withdraw { user: to, amount }.publish(&env);
    }

    /// Move funds between idle and deployed so that deployed == total * target.
    /// Positive `moved` = idle -> deployed, negative = deployed -> idle.
    pub fn rebalance(env: Env, job_id: u64) -> i128 {
        keeper(&env).require_auth();
        let job_key = DataKey::Job(job_id);
        if env.storage().persistent().has(&job_key) {
            panic_with_error!(&env, Error::JobAlreadyProcessed);
        }
        let s = env.storage().instance();
        let target_bps: u32 = s.get(&DataKey::TargetBps).unwrap_or(0);
        let mut idle = get_i128(&env, &DataKey::Idle);
        let mut deployed = get_i128(&env, &DataKey::Deployed);
        let total = idle + deployed;
        let target_deployed = total * (target_bps as i128) / 10_000;
        let moved = target_deployed - deployed;
        if moved == 0 {
            panic_with_error!(&env, Error::NothingToRebalance);
        }
        idle -= moved;
        deployed += moved;

        #[cfg(feature = "v2")]
        let fee = {
            let fee = moved.abs() * KEEPER_FEE_BPS / 10_000;
            idle -= fee;
            let fees = get_i128(&env, &DataKey::Fees) + fee;
            s.set(&DataKey::Fees, &fees);
            fee
        };

        s.set(&DataKey::Idle, &idle);
        s.set(&DataKey::Deployed, &deployed);
        let n: u64 = s.get(&DataKey::Rebalances).unwrap_or(0);
        s.set(&DataKey::Rebalances, &(n + 1));
        env.storage().persistent().set(&job_key, &env.ledger().sequence());
        env.storage()
            .persistent()
            .extend_ttl(&job_key, TTL_THRESHOLD, TTL_EXTEND_TO);
        bump(&env);

        #[cfg(not(feature = "v2"))]
        Rebalanced { job_id, moved, idle, deployed }.publish(&env);
        #[cfg(feature = "v2")]
        Rebalanced { job_id, moved, idle, deployed, fee }.publish(&env);
        moved
    }

    pub fn set_target(env: Env, target_bps: u32) {
        admin(&env).require_auth();
        if target_bps > 10_000 {
            panic_with_error!(&env, Error::InvalidTarget);
        }
        env.storage().instance().set(&DataKey::TargetBps, &target_bps);
        bump(&env);
        TargetSet { target_bps }.publish(&env);
    }

    /// Admin-gated in-place upgrade, called by `ctg upgrade vault`.
    pub fn upgrade(env: Env, new_wasm_hash: BytesN<32>) {
        admin(&env).require_auth();
        Upgraded { from_version: VERSION, new_wasm_hash: new_wasm_hash.clone() }.publish(&env);
        env.deployer().update_current_contract_wasm(new_wasm_hash);
    }

    #[cfg(feature = "v2")]
    pub fn stats(env: Env) -> Stats {
        let s = env.storage().instance();
        Stats {
            rebalances: s.get(&DataKey::Rebalances).unwrap_or(0),
            fees_collected: get_i128(&env, &DataKey::Fees),
        }
    }
}

#[cfg(test)]
mod test;
