---
sidebar_position: 1
---

# Cluster Setup

CAIPE deploys on any Kubernetes 1.28+ cluster. Pick the option that fits your environment and proceed to [Deploy with Helm](./setup.md) once your cluster is ready.

---

## Option 1 — KinD

Use the [KinD setup guide](../kind/setup.md) to create a local cluster and install CAIPE.
For a manual install, create the cluster using the [KinD quick start](https://kind.sigs.k8s.io/docs/user/quick-start/), then [deploy with Helm](./setup.md).

---

## Option 2 — AWS EKS

For a new Auto Mode cluster, follow the [EKS Auto Mode setup guide](../eks/setup.md).
It uses a separate cluster config example, storage class, RAG NodePool, and
Helm values overlay. Existing managed-node-group clusters can continue using
`deploy/eks/dev-eks-cluster-config.yaml.example` and their current Helm values.
Auto Mode includes load balancing, so its setup does not require a separate
AWS Load Balancer Controller install.

---

## Other cloud providers

The Helm install works on any conformant cluster. Follow your provider's managed Kubernetes guide:

| Provider | Managed Service |
|----------|----------------|
| Google Cloud | [GKE](https://cloud.google.com/kubernetes-engine/docs/quickstart) |
| Microsoft Azure | [AKS](https://learn.microsoft.com/en-us/azure/aks/quickstart-portal) |
| Self-managed | Any `kubeadm` or Rancher cluster |

Once `kubectl get nodes` shows your nodes in `Ready` state, proceed to [Deploy with Helm →](./setup.md)
