# Test suite: Shop checkout

Environment: https://staging.shop.example.com (staging: data changes are allowed)
Precondition: you are logged in as a test customer with an empty cart.
Claude does not log in for you: sign in in Chrome first, then run the suite.

Run it in Claude Code with:

    /run-ui-tests examples/test-cases.md

or just: "Run the test cases in examples/test-cases.md on my current tab."

---

## TC-01 Add a product to the cart

Steps:
1. Go to /products
2. Click "Add to cart" on the first product
3. Click "Cart" in the header

Expected:
- The cart shows exactly 1 item
- The item name matches the product added in step 2
- The total is not $0.00
- No console errors

## TC-02 Invalid coupon is rejected

Steps:
1. In the cart, type "NOTREAL" into the "Coupon code" field
2. Click "Apply"

Expected:
- An error message containing "invalid" appears
- The total does not change

## TC-03 Quantity update recalculates the total

Steps:
1. In the cart, set the quantity of the item to 3
2. Wait for the total to update

Expected:
- The total equals 3 × the unit price
- The request that updates the cart returns 200

## TC-04 Remove the item

Steps:
1. Click "Remove" next to the item
2. Answer "OK" if a confirmation dialog appears

Expected:
- The cart shows the empty state message ("Your cart is empty")
- The header cart count is 0
