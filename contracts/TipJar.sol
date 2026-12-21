// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title TipJar
/// @author thebroje
/// @notice Collects ERC-20 tips (for example a USDC-like stablecoin) on behalf of recipients.
///         Anyone can deposit for a recipient; only the recipient can withdraw their balance.
///         The owner sets a fee in basis points, capped at MAX_FEE_BPS, that is taken at deposit
///         time and can be swept by the owner. The owner can pause deposits but can never move,
///         freeze or reduce a recipient's balance.
/// @dev Accounting invariant: token.balanceOf(this) >= sum(balanceOf) + accruedFees.
///      Tokens that deliver less than the requested amount (fee-on-transfer) are rejected.
///      Rebasing tokens are not supported.
contract TipJar is Ownable2Step, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice Hard cap for the fee: 1,000 bps = 10%. Not changeable after deployment.
    uint16 public constant MAX_FEE_BPS = 1_000;

    /// @notice 10,000 bps = 100%.
    uint16 public constant BPS_DENOMINATOR = 10_000;

    /// @notice The only token this jar accepts.
    IERC20 public immutable token;

    /// @notice Current fee in basis points, applied to new deposits.
    uint16 public feeBps;

    /// @notice Fees collected and not yet withdrawn by the owner.
    uint256 public accruedFees;

    /// @notice Withdrawable balance of each recipient, net of fees.
    mapping(address recipient => uint256 amount) public balanceOf;

    /// @notice A payer deposited `amount` for `recipient`; `fee` of it went to the owner.
    event Deposited(address indexed payer, address indexed recipient, uint256 amount, uint256 fee);

    /// @notice `recipient` withdrew `amount` and sent it to `to`.
    event Withdrawn(address indexed recipient, address indexed to, uint256 amount);

    /// @notice The fee changed (also emitted once at deployment with previousFeeBps = 0).
    event FeeUpdated(uint16 previousFeeBps, uint16 newFeeBps);

    /// @notice The owner swept `amount` of accrued fees to `to`.
    event FeesWithdrawn(address indexed to, uint256 amount);

    /// @notice An address argument was the zero address.
    error ZeroAddress();

    /// @notice An amount argument was zero (or there were no fees to withdraw).
    error ZeroAmount();

    /// @notice The requested fee is above MAX_FEE_BPS.
    error FeeTooHigh(uint256 requested, uint256 max);

    /// @notice The caller tried to withdraw more than their balance.
    error InsufficientBalance(uint256 available, uint256 requested);

    /// @notice The token delivered a different amount than requested (fee-on-transfer token).
    error TransferAmountMismatch(uint256 expected, uint256 received);

    /// @notice Renouncing ownership is disabled: it would lock the accrued fees and the pause switch.
    error OwnershipRenounceDisabled();

    /// @param token_ ERC-20 token accepted by this jar.
    /// @param initialOwner Owner allowed to change the fee, pause and sweep fees.
    /// @param initialFeeBps Initial fee in basis points (at most MAX_FEE_BPS).
    constructor(IERC20 token_, address initialOwner, uint16 initialFeeBps) Ownable(initialOwner) {
        if (address(token_) == address(0)) revert ZeroAddress();
        if (initialFeeBps > MAX_FEE_BPS) revert FeeTooHigh(initialFeeBps, MAX_FEE_BPS);
        token = token_;
        feeBps = initialFeeBps;
        emit FeeUpdated(0, initialFeeBps);
    }

    /// @notice Splits a deposit of `amount` into the fee and the net amount credited to the recipient.
    /// @dev The fee rounds down, so rounding always favours the recipient.
    function quoteDeposit(uint256 amount) public view returns (uint256 fee, uint256 net) {
        fee = (amount * feeBps) / BPS_DENOMINATOR;
        net = amount - fee;
    }

    /// @notice Deposits `amount` of the token for `recipient`. The caller must approve this contract first.
    /// @return net Amount credited to the recipient after the fee.
    function deposit(address recipient, uint256 amount) external nonReentrant whenNotPaused returns (uint256 net) {
        if (recipient == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();

        // The transfer happens before the bookkeeping so the amount actually received can be checked;
        // nonReentrant protects this ordering.
        uint256 balanceBefore = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = token.balanceOf(address(this)) - balanceBefore;
        if (received != amount) revert TransferAmountMismatch(amount, received);

        uint256 fee;
        (fee, net) = quoteDeposit(amount);
        balanceOf[recipient] += net;
        accruedFees += fee;

        emit Deposited(msg.sender, recipient, amount, fee);
    }

    /// @notice Withdraws `amount` of the caller's balance and sends it to `to`.
    /// @dev Works while paused: pausing only stops new deposits.
    function withdraw(uint256 amount, address to) external nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        uint256 available = balanceOf[msg.sender];
        if (amount > available) revert InsufficientBalance(available, amount);

        unchecked {
            balanceOf[msg.sender] = available - amount;
        }
        emit Withdrawn(msg.sender, to, amount);

        token.safeTransfer(to, amount);
    }

    /// @notice Sends all accrued fees to `to`. Owner only.
    function withdrawFees(address to) external onlyOwner nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        uint256 amount = accruedFees;
        if (amount == 0) revert ZeroAmount();

        accruedFees = 0;
        emit FeesWithdrawn(to, amount);

        token.safeTransfer(to, amount);
    }

    /// @notice Sets the fee for future deposits. Owner only; at most MAX_FEE_BPS.
    function setFeeBps(uint16 newFeeBps) external onlyOwner {
        if (newFeeBps > MAX_FEE_BPS) revert FeeTooHigh(newFeeBps, MAX_FEE_BPS);
        emit FeeUpdated(feeBps, newFeeBps);
        feeBps = newFeeBps;
    }

    /// @notice Stops new deposits. Withdrawals keep working. Owner only.
    function pause() external onlyOwner {
        _pause();
    }

    /// @notice Resumes deposits. Owner only.
    function unpause() external onlyOwner {
        _unpause();
    }

    /// @notice Always reverts: ownership can be transferred (two-step) but never renounced.
    function renounceOwnership() public pure override {
        revert OwnershipRenounceDisabled();
    }
}
