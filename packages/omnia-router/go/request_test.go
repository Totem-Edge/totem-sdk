package omniarouter

import (
	"encoding/json"
	"errors"
	"testing"
)

func TestPaymentRequestJSONPreservesFinancialLimits(t *testing.T) {
	req, err := BuildPaymentRequestWithLimits("150", "0xBBBB", "1000", "invoice", PaymentRequestLimits{
		MaxFee:         "7",
		MaxInputAmount: "11",
		MinAmountOut:   "5",
	})
	if err != nil {
		t.Fatalf("BuildPaymentRequestWithLimits: %v", err)
	}
	raw, err := json.Marshal(req)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	for key, want := range map[string]string{
		"maxFee":         "7",
		"maxInputAmount": "11",
		"minAmountOut":   "5",
	} {
		got, ok := decoded[key].(string)
		if !ok || got != want {
			t.Errorf("%s: got %v, want %q", key, decoded[key], want)
		}
	}
}

func TestBuildPaymentRequestLegacySignatureStaysCompatible(t *testing.T) {
	req, err := BuildPaymentRequest("1", "0x00", "10", "memo")
	if err != nil {
		t.Fatalf("BuildPaymentRequest: %v", err)
	}
	if req.Amount != "1" || req.TokenID != "0x00" || req.ExpiryBlock != "10" || req.Description != "memo" {
		t.Fatalf("unexpected request: %+v", req)
	}
	if req.MaxFee != "" || req.MaxInputAmount != "" || req.MinAmountOut != "" {
		t.Fatalf("unexpected default limits: %+v", req)
	}
	raw, err := json.Marshal(req)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	for _, key := range []string{"maxFee", "maxInputAmount", "minAmountOut"} {
		if _, ok := decoded[key]; ok {
			t.Errorf("legacy request unexpectedly carried %s", key)
		}
	}
}

func TestBuildCrossTokenRequestWithLimits(t *testing.T) {
	req, err := BuildCrossTokenRequestWithLimits("150", "0xBBBB", "1000", "invoice", PaymentRequestLimits{
		MaxInputAmount: "11",
		MinAmountOut:   "5",
	})
	if err != nil {
		t.Fatalf("BuildCrossTokenRequestWithLimits: %v", err)
	}
	if req.MaxInputAmount != "11" || req.MinAmountOut != "5" {
		t.Fatalf("limits not preserved: %+v", req)
	}
	if errors.Is(err, nil) && req.TokenID != "0xBBBB" {
		t.Fatalf("token changed: %+v", req)
	}
}
