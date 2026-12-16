// The Kubernetes core/v1 types the Pipeline CRD embeds in a stage's `worker` block. They are
// written by hand, field for field, from the schema of the pinned CRD (test/crd/testdata), with
// quantities as strings: the core takes no dependency (docs/adr/0001-zero-dependency-core.md).
// The meaning of each field is the one in the Kubernetes API reference, so it is not repeated.

/** An environment variable of the worker container (`EnvVar`). */
export interface EnvVar {
  name: string;
  value?: string;
  valueFrom?: EnvVarSource;
}

/** Where an environment variable's value comes from; exactly one field is set. */
export interface EnvVarSource {
  configMapKeyRef?: KeySelector;
  fieldRef?: ObjectFieldSelector;
  fileKeyRef?: FileKeySelector;
  resourceFieldRef?: ResourceFieldSelector;
  secretKeyRef?: KeySelector;
}

/** One key of a Secret or ConfigMap (`SecretKeySelector`, `ConfigMapKeySelector`). */
export interface KeySelector {
  name: string;
  key: string;
  optional?: boolean;
}

/** A field of the worker pod (`ObjectFieldSelector`). */
export interface ObjectFieldSelector {
  apiVersion?: string;
  fieldPath: string;
}

/** A key of a file in a volume (`FileKeySelector`). */
export interface FileKeySelector {
  key: string;
  optional?: boolean;
  path: string;
  volumeName: string;
}

/** A resource request or limit of the worker container (`ResourceFieldSelector`). */
export interface ResourceFieldSelector {
  containerName?: string;
  /** A quantity such as `1Mi`. */
  divisor?: string;
  resource: string;
}

/** Imports every key of a Secret or ConfigMap as environment variables (`EnvFromSource`). */
export interface EnvFromSource {
  configMapRef?: EnvSource;
  prefix?: string;
  secretRef?: EnvSource;
}

/** A Secret or ConfigMap to import (`SecretEnvSource`, `ConfigMapEnvSource`). */
export interface EnvSource {
  name: string;
  optional?: boolean;
}

/** A reference to a Secret in the pipeline's namespace (`LocalObjectReference`). */
export interface LocalObjectReference {
  name: string;
}

/** Resource requests and limits (`ResourceRequirements`); quantities are strings such as `500m` or `256Mi`. */
export interface ResourceRequirements {
  claims?: ResourceClaim[];
  limits?: Record<string, string>;
  requests?: Record<string, string>;
}

/** A claim of a resource the pod uses (`ResourceClaim`). */
export interface ResourceClaim {
  name: string;
  request?: string;
}

/** A toleration of a node taint (`Toleration`). */
export interface Toleration {
  effect?: string;
  key?: string;
  operator?: string;
  tolerationSeconds?: number;
  value?: string;
}

/** The pod security context (`PodSecurityContext`). It replaces the one the orchestrator sets by default; it is not merged with it. */
export interface PodSecurityContext {
  appArmorProfile?: AppArmorProfile;
  fsGroup?: number;
  fsGroupChangePolicy?: string;
  runAsGroup?: number;
  runAsNonRoot?: boolean;
  runAsUser?: number;
  seLinuxChangePolicy?: string;
  seLinuxOptions?: SeLinuxOptions;
  seccompProfile?: SeccompProfile;
  supplementalGroups?: number[];
  supplementalGroupsPolicy?: string;
  sysctls?: Sysctl[];
  windowsOptions?: WindowsSecurityContextOptions;
}

/** The container security context (`SecurityContext`). It replaces the one the orchestrator sets by default; it is not merged with it. */
export interface SecurityContext {
  allowPrivilegeEscalation?: boolean;
  appArmorProfile?: AppArmorProfile;
  capabilities?: Capabilities;
  privileged?: boolean;
  procMount?: string;
  readOnlyRootFilesystem?: boolean;
  runAsGroup?: number;
  runAsNonRoot?: boolean;
  runAsUser?: number;
  seLinuxOptions?: SeLinuxOptions;
  seccompProfile?: SeccompProfile;
  windowsOptions?: WindowsSecurityContextOptions;
}

/** The AppArmor profile of the pod or container (`AppArmorProfile`). */
export interface AppArmorProfile {
  localhostProfile?: string;
  type: string;
}

/** The seccomp profile of the pod or container (`SeccompProfile`). */
export interface SeccompProfile {
  localhostProfile?: string;
  type: string;
}

/** The SELinux label of the pod or container (`SELinuxOptions`). */
export interface SeLinuxOptions {
  level?: string;
  role?: string;
  type?: string;
  user?: string;
}

/** Windows-specific options of a security context (`WindowsSecurityContextOptions`). */
export interface WindowsSecurityContextOptions {
  gmsaCredentialSpec?: string;
  gmsaCredentialSpecName?: string;
  hostProcess?: boolean;
  runAsUserName?: string;
}

/** The Linux capabilities added to and dropped from the container (`Capabilities`). */
export interface Capabilities {
  add?: string[];
  drop?: string[];
}

/** A namespaced kernel parameter of the pod (`Sysctl`). */
export interface Sysctl {
  name: string;
  value: string;
}
